# VoiceDesk local voice validation

This adapts the original VoiceDesk repository to Gemini Live and local PostgreSQL.
Keep credentials in backend/.env; never paste or commit them. Run the application
as a loopback-only demo with synthetic data. It is not ready to accept patient data.

## Browser check

Open http://127.0.0.1:3010/ in desktop Chrome or Edge. Click **Test microphone**
and speak for a few seconds. The test checks input level in the browser and then
releases the device; it does not make an AI request. If there is no level,
select the built-in microphone (Microphone Array on the current PC) or the USB
microphone that is actually in use, and check the browser's site permission.
Start a call, wait for Alex to speak, and ask a non-sensitive test question.
Confirm both a caller transcript and an audible reply.

## Before production

- Authenticate the operator UI and scope tokens and event access to one call.
  The upstream monitor and event endpoints are local demo endpoints.
- Serve the app over HTTPS and use short-lived, least-privilege call tokens.
- Set and test a transcript retention policy; do not log transcript or customer
  information to application or browser consoles.
- Verify call concurrency, reconnects, microphone denial and audio routing on
  each supported browser. Load-test the worker and add readiness and alerting.
- Test booking, cancellation, slot conflicts, and optional telephony with
  isolated demo accounts before enabling them for customers.
