-- New apps a key may create without asking each time. The person approving
-- `astrodock login` chooses the number; each new app spends one, and at zero
-- every new app asks for approval again, as before.
ALTER TABLE cli_logins ADD COLUMN IF NOT EXISTS app_allowance integer NOT NULL DEFAULT 0;
ALTER TABLE api_tokens ADD COLUMN IF NOT EXISTS app_allowance integer NOT NULL DEFAULT 0;
