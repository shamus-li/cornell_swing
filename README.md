# Swing Syndicate at Cornell

The website for Cornell’s swing dance club: [swingsyndicate.club](https://swingsyndicate.club). It includes the public site, the officers’ manager at `/manage`, and the door check-in kiosk at `/check-in`. One Cloudflare Worker serves all three.

## Development

Use Node 22.

```sh
npm ci
npm run dev
```

`npm run dev` serves every page with sample data from `dev/`, so it needs no accounts or secrets. When a page needs new data, add it to `dev/mock-data.ts`.

`npm run dev:worker` builds the site and runs the real Worker locally with a local database. It reads secrets from `check-in/.dev.vars` and talks to the club’s real Notion and Google Sheets, so use it with care.

## Tests

```sh
npm test
npm run build
npm run test:build
```

`npm run test:build` checks the built site, so run it after `npm run build`. The Square sandbox tests run only when `SQUARE_SANDBOX_TOKEN` is set in the shell or in `.env.local`.

## Deploying

A push to `main` deploys to production. GitHub Actions runs the tests, applies database migrations, then deploys the Worker.

Migrations run before the new code goes live, so the code that is live must keep working with the new schema. To remove a column, first deploy code that no longer uses it, then drop it in a later deploy.

Secrets are listed under `secrets` in `wrangler.jsonc` and set with `npx wrangler secret put <NAME>`. After changing bindings in `wrangler.jsonc`, run `npm run worker:types`.

## Hero images

```sh
npm run hero:image -- <slot 1-4> <image path>
```

This resizes a photo for one of the four homepage hero slots and writes it to `assets/`.
