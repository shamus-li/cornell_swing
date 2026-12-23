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

## Demo mode

Add `?demo` to any page of the live site to use it with sample data, such as [swingsyndicate.club/check-in/?demo](https://swingsyndicate.club/check-in/?demo). Every request is answered in the browser, so nothing is saved or charged. The public pages keep showing the real events, and their forms save nothing. The check-in and manager pages still ask you to sign in.

Demo mode lasts until you choose Exit or close the tab. At check-in, the bar at the bottom also picks what to show, such as a paid event or a card that isn't accepted. It works under `npm run dev` too.

## Inspecting the live site

```sh
npm run live
```

This checks the public pages, the sign-in on private pages, the last deploy, Square, the calendars and the RSVP sheet. It only reads, and it needs `wrangler` and `gh` to be signed in.

- `npm run live -- door` lists the latest 30 door sales, without names.
- `npm run live:watch` shows requests and errors as they happen, until you press Control-C. Errors can include people's emails.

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
