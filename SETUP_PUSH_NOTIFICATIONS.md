# Reminder delivery

Bills and Loans show in-app reminders using the Manila calendar. Background push is off by default.

## Before enabling delivery

1. Retire the previously published VAPID pair. Treat the private key as compromised even after removing it from the current guide. Never reuse it.
2. Generate a fresh P-256 VAPID pair on a trusted device. Store the private key only in the server secret manager. Configure VAPID_PRIVATE_KEY, VAPID_PUBLIC_KEY and VAPID_SUBJECT for the sender. Only VITE_VAPID_PUBLIC_KEY belongs in the web build.
3. Validate the sender and its authentication on an isolated project. Use a trusted scheduler with a server-only credential in a vault. Check delivery to a test device before scheduling production sends. The existing sender needs transport verification.
4. Set VITE_PUSH_ENABLED=true only after verifying delivery and switching to the new public key. Rebuild the client and service worker. Disconnect old subscriptions and register each device with the new key.
5. Confirm the daily schedule, device receipt and notification click destination. Never put a private key or scheduler token in the repo, SQL job text or browser build.
