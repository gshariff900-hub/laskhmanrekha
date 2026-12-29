# Lakshman Rekha: GIS Election Check Post Management
Check post inspection and suspect vehicle alert app for Shivamogga district (hackathon prototype, not an official police system).

## Problem
Paper check post logs are slow to search, and suspect vehicle details reach nearby businesses late.

## Features
Plate photo gate, checklists, digital signature, clearance pass, live map, suspect alerts, plate match warning, sighting reports, capture status, public partner portal.

## Run (demo mode)
`python3 -m http.server 8000`, then open http://localhost:8000.
Demo logins: KA-SMG-101 / shimoga101, KA-SMG-102 / shimoga102.

## Cloud mode (Supabase)
1. Run `supabase/schema.sql` in the SQL Editor. It **replaces** any existing sg_ tables.
2. Turn off public sign-ups in Authentication settings.
3. Add users `<officer-id>@shimogaguard.example` (lowercase, auto-confirm, password 6+ characters).
4. Add their profiles using the SQL at the bottom of the schema.
5. Put your URL and publishable key in `js/config.js`.

## Host on GitHub Pages
Push these files to the repo root, then Settings > Pages > Deploy from branch > main / root.

## Simulated or limited
- Broadcast progress, plate images and camera images are simulated. There is no real number plate recognition.
- Partners and contacts are fictional.
- WhatsApp opens a draft; the user sends it.
- Signature and profile photo stay on the device in cloud mode (signed records do sync).
- Evidence photos are in a public bucket: anyone with a photo's link can view it.
- Public sighting submissions have no spam limit.

## Next
Private photo storage, spam protection, real plate recognition, automatic notifications.
