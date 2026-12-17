# Matze-Backend (Cloudflare Worker)

Nimmt Anfragen vom Formular an, speichert sie (Durable Object, EU), verschickt E-Mails über Resend und liefert die Daten für `dashboard.html`.

Cloudflare: **Workers & Pages > Create > Import a repository > matze**, Root directory `worker`, Deploy command `npx wrangler deploy`.

Geheimnisse unter **Settings > Variables and Secrets** (Typ *Secret*), niemals in dieses öffentliche Repository:

| Name | Inhalt |
|---|---|
| `RESEND_API_KEY` | API-Key aus Resend (nur Senderecht) |
| `ADMIN_PASSWORD` | Passwort für das Dashboard, mindestens 10 Zeichen |
| `TEST_EMAIL` | Adresse für Testmails und Benachrichtigungen |

Danach die Worker-Adresse in `assets/js/automation-config.js` eintragen.

Ohne eigene Domain verschickt Resend nur an die Adresse des Resend-Kontos. Für echte Kunden: Domain in Resend freigeben, `MAIL_FROM` in `wrangler.jsonc` ändern, Testmodus im Dashboard ausschalten.
