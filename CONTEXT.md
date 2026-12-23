# Drome

Drome is a local-first tracker for 75-day challenges with optional account sync and friend groups.

## Language

**Day board**

The phone screen showing the active challenge's task status, water pace, and progress.

**Session**:
One installed sign-in to a Drome account on this device, represented by an access token and a rotating refresh token. A new sign-in starts a new session even for the same account, and local challenge ownership can outlast a session.

**Sync round-trip**:
A single push and pull exchange between a device and the server for a Drome account, carrying event history, challenge config, and sync cursors.
