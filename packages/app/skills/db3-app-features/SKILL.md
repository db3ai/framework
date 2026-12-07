---
name: db3-app-features
description: Adding common product features to a db3 framework app with framework packages instead of writing them from scratch - sign-in and accounts, file uploads and images, email, payments and credits, and AI chat or agents. Use when a db3 framework app needs one of these features.
---

# Product features from db3 packages

A db3 framework app gets most product features from packages, so they work with db3 Cloud's database, storage and billing without extra services. Prefer them to hand-written versions or outside services.

| Feature | Where it lives | Read first |
| --- | --- | --- |
| Sign-in, sessions, organisations, members | `@db3.ai/app/auth` | `src/auth/README.md` |
| Account settings pages | `@db3.ai/account` | its `README.md` |
| File uploads, images, previews | `@db3.ai/app/media` and `@db3.ai/app/storage` | `src/media/README.md`, `src/storage/README.md` |
| Email | `@db3.ai/app/mail` | `src/mail/README.md` |
| In-app and push notifications | `@db3.ai/app/notifications` | `src/notifications/README.md` |
| Subscriptions, credits and invoices | `@db3.ai/app/billing` with `@db3.ai/billing-stripe` | `src/billing/README.md` |
| AI chat, agents, memory | `@db3.ai/app/ai` | `src/ai/README.md` |
| Live pages | `@db3.ai/app/websocket` | `src/websocket/README.md` |

Paths are inside the installed `@db3.ai/app` package; find it with `node -p "require.resolve('@db3.ai/app/agent-instructions')"`. Some packages, such as `@db3.ai/account` and `@db3.ai/billing-stripe`, are in the framework repository but not on npm yet: check `package.json` before relying on one, and if it is missing, say so rather than writing a copy.

## How to add a feature

1. Read the package's README and examples, and check what the installed version exports.
2. Register its models and generate a migration; commit the migration.
3. Put secrets (API keys, Stripe keys) in environment variables, never in code. On db3 Cloud they are set per environment under Variables.
4. Keep the product's own rules (who may do what, prices, wording) in the app, not in copies of package code.
5. Test the whole flow through the app's own routes, including failure cases such as a declined card or an upload that is too large.
