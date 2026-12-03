# Secrets Rule
- Never read, print, edit or commit `.env`, `*.pem`, `*.key`, credentials files.
- Config comes from environment variables; document names (not values) in `.env.example`.
- Never log full phone numbers, emails, addresses or tokens; mask them (`***1234`).
- Never put contact details in URLs or error messages.
- If a secret appears in output or a diff, stop and tell the user.
