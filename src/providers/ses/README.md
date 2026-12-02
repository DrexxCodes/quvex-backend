# SES mailer

Stage 10. Checks `APP_ENV`: `local` logs a preview to the console and sends nothing, `prod` sends through
Amazon SES. Sender format: `<storename>@<EMAIL_DOMAIN>` with the store name slugified.
