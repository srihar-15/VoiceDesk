import os
from pathlib import Path
from datetime import datetime
from dotenv import load_dotenv
import psycopg
from psycopg.rows import dict_row

load_dotenv(os.path.join(os.path.dirname(__file__), ".env"))


def get_db_url() -> str:
    url = os.getenv("DATABASE_URL", "")
    if not url:
        raise ValueError("DATABASE_URL environment variable is not set")
    return url


async def connect_db(**kwargs):
    if os.getenv("VOICEDESK_DB_SCHEMA") != "voicedesk":
        return await psycopg.AsyncConnection.connect(get_db_url(), **kwargs)
    cert = Path.home() / ".serviceflow-runtime" / "supabase-prod-ca-2021.crt"
    conn = await psycopg.AsyncConnection.connect(
        get_db_url(), sslmode="verify-full", sslrootcert=str(cert), connect_timeout=8, **kwargs
    )
    try:
        await conn.execute("SET search_path TO voicedesk")
        await conn.commit()
        return conn
    except Exception:
        await conn.close()
        raise


import re
from datetime import timedelta

def _parse_dur_mins(duration: int | str) -> int:
    if isinstance(duration, int) and not isinstance(duration, bool):
        minutes = duration
    else:
        match = re.fullmatch(r"(\d{1,3})\s*(m|min|minutes?|h|hours?)?", str(duration).strip().lower())
        if not match:
            raise ValueError("Invalid appointment duration")
        minutes = int(match[1]) * (60 if (match[2] or "").startswith("h") else 1)
    if not 15 <= minutes <= 120 or minutes % 15:
        raise ValueError("Duration must be 15 to 120 minutes in 15-minute increments")
    return minutes


def validate_business_slot(date_time: str, duration: int | str) -> None:
    start = datetime.strptime(date_time, "%Y-%m-%d %H:%M")
    end = start + timedelta(minutes=_parse_dur_mins(duration))
    if start.weekday() >= 5 or start.hour < 9 or end > start.replace(hour=17, minute=0):
        raise ValueError("Appointments must be Monday–Friday, 9 AM–5 PM IST")


async def init_db():
    if os.getenv("VOICEDESK_DB_SCHEMA") == "voicedesk":
        async with await connect_db() as conn:
            await conn.execute("SELECT 1 FROM appointments LIMIT 0")
        return
    conn = await connect_db()
    async with conn:
        await conn.execute("""
            CREATE TABLE IF NOT EXISTS appointments (
                id SERIAL PRIMARY KEY,
                cal_booking_uid TEXT,
                caller_name TEXT NOT NULL,
                reason TEXT,
                date_time TEXT NOT NULL,
                contact_number TEXT,
                email TEXT,
                status TEXT DEFAULT 'confirmed',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        """)
        await conn.execute("ALTER TABLE appointments ADD COLUMN IF NOT EXISTS email TEXT;")
        await conn.execute("ALTER TABLE appointments ADD COLUMN IF NOT EXISTS duration INT DEFAULT 30;")


class SlotConflict(Exception):
    pass


# One calendar per VoiceDesk instance. Serialize scheduling mutations so a check
# and insert/update cannot race across async workers.
async def _lock_calendar(conn):
    await conn.execute("SELECT pg_advisory_xact_lock(80265031)")


async def _available_on_connection(conn, date_time, duration, exclude_booking_id=None):
    start = datetime.strptime(date_time, "%Y-%m-%d %H:%M")
    end = start + timedelta(minutes=duration)
    cur = await conn.execute(
        """SELECT date_time, COALESCE(duration, 30) FROM appointments
           WHERE status = 'confirmed' AND date_time >= %s AND date_time < %s
             AND (%s::integer IS NULL OR id != %s::integer)""",
        ((start - timedelta(days=1)).strftime("%Y-%m-%d"),
         (end + timedelta(days=1)).strftime("%Y-%m-%d"),
         exclude_booking_id, exclude_booking_id),
    )
    for row in await cur.fetchall():
        date_value, existing_duration = tuple(row.values()) if isinstance(row, dict) else row
        try:
            existing = datetime.strptime(date_value, "%Y-%m-%d %H:%M")
        except ValueError:
            continue
        if start < existing + timedelta(minutes=existing_duration) and existing < end:
            return False
    return True


async def save_booking(
    caller_name: str,
    reason: str,
    date_time: str,
    contact_number: str,
    cal_booking_uid: str | None = None,
    email: str = "",
    duration: int | str = 30,
) -> int:
    dur_mins = _parse_dur_mins(duration)
    validate_business_slot(date_time, dur_mins)
    conn = await connect_db(row_factory=dict_row)
    async with conn:
        await _lock_calendar(conn)
        if not await _available_on_connection(conn, date_time, dur_mins):
            raise SlotConflict("The requested slot is no longer available")
        cur = await conn.execute(
            """INSERT INTO appointments
               (cal_booking_uid, caller_name, reason, date_time, contact_number, email, duration)
               VALUES (%s, %s, %s, %s, %s, %s, %s) RETURNING id""",
            (cal_booking_uid, caller_name, reason, date_time, contact_number, email, dur_mins),
        )
        row = await cur.fetchone()
        return row["id"]


async def check_slot_available(date_time: str, exclude_booking_id: int | None = None, duration: int | str = 30) -> bool:
    try:
        new_dur = _parse_dur_mins(duration)
        validate_business_slot(date_time, new_dur)
        new_start = datetime.strptime(date_time, "%Y-%m-%d %H:%M")
    except Exception:
        return False
    new_end = new_start + timedelta(minutes=new_dur)
    date_prefix = date_time[:10]

    conn = await connect_db()
    async with conn:
        if exclude_booking_id is not None:
            cur = await conn.execute(
                "SELECT date_time, COALESCE(duration, 30) FROM appointments WHERE date_time LIKE %s AND status = 'confirmed' AND id != %s",
                (f"{date_prefix}%", exclude_booking_id),
            )
        else:
            cur = await conn.execute(
                "SELECT date_time, COALESCE(duration, 30) FROM appointments WHERE date_time LIKE %s AND status = 'confirmed'",
                (f"{date_prefix}%",),
            )
        rows = await cur.fetchall()

    for dt_str, ex_dur in rows:
        try:
            ex_start = datetime.strptime(dt_str, "%Y-%m-%d %H:%M")
            ex_end = ex_start + timedelta(minutes=int(ex_dur))
            # Check overlap
            if new_start < ex_end and ex_start < new_end:
                return False
        except Exception:
            continue
    return True


async def get_available_slots(date: str, duration: int | str = 30) -> list[str]:
    """Return available 30-minute intervals that have enough free room for the requested duration."""
    dur_mins = _parse_dur_mins(duration)
    all_slots = []
    # Generate slots every 30 mins from 9:00 to 17:00
    for h in range(9, 17):
        all_slots.append(f"{date} {h:02d}:00")
        all_slots.append(f"{date} {h:02d}:30")

    available = []
    for s in all_slots:
        if await check_slot_available(s, duration=dur_mins):
            available.append(s)
    return available


async def get_booking(booking_id: int) -> dict | None:
    conn = await connect_db(row_factory=dict_row)
    async with conn:
        cur = await conn.execute(
            "SELECT * FROM appointments WHERE id = %s", (booking_id,)
        )
        row = await cur.fetchone()
        return dict(row) if row else None


async def cancel_booking(booking_id: int) -> bool:
    conn = await connect_db()
    async with conn:
        cur = await conn.execute(
            "UPDATE appointments SET status = 'cancelled' WHERE id = %s AND status = 'confirmed'",
            (booking_id,),
        )
        return cur.rowcount > 0


async def reschedule_booking(booking_id: int, new_date_time: str, cal_uid: str | None = None) -> bool:
    conn = await connect_db()
    async with conn:
        await _lock_calendar(conn)
        cur = await conn.execute("SELECT COALESCE(duration, 30) FROM appointments WHERE id = %s AND status = 'confirmed'", (booking_id,))
        row = await cur.fetchone()
        if not row:
            return False
        validate_business_slot(new_date_time, row[0])
        if not await _available_on_connection(conn, new_date_time, row[0], booking_id):
            return False
        cur = await conn.execute(
            "UPDATE appointments SET date_time = %s, cal_booking_uid = COALESCE(%s, cal_booking_uid) WHERE id = %s AND status = 'confirmed'",
            (new_date_time, cal_uid, booking_id),
        )
        return cur.rowcount > 0


async def get_all_bookings() -> list[dict]:
    conn = await connect_db(row_factory=dict_row)
    async with conn:
        cur = await conn.execute(
            "SELECT * FROM appointments ORDER BY created_at DESC"
        )
        rows = await cur.fetchall()
        return [dict(row) for row in rows]


async def lookup_booking(query: str) -> list[dict]:
    clean_q = query.strip()
    q_like = f"%{clean_q.lower()}%"
    conn = await connect_db(row_factory=dict_row)
    async with conn:
        if clean_q.isdigit():
            cur = await conn.execute(
                "SELECT * FROM appointments WHERE id = %s OR contact_number LIKE %s ORDER BY id DESC LIMIT 5",
                (int(clean_q), q_like),
            )
        else:
            cur = await conn.execute(
                "SELECT * FROM appointments WHERE LOWER(caller_name) LIKE %s OR contact_number LIKE %s OR LOWER(email) LIKE %s ORDER BY id DESC LIMIT 5",
                (q_like, q_like, q_like),
            )
        rows = await cur.fetchall()
        return [dict(row) for row in rows]
