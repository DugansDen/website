# Site functions

Three read-only functions behind the public site. They never write to a database.

| URL | What it returns |
| --- | --- |
| `/.netlify/functions/inventory` | The public inventory as JSON (`generated`, `singles`, `graded`, `sealed`, `source`, `image_source`). Prices leave as a band only. |
| `/.netlify/functions/schedule` | Upcoming shows flagged "show on website" as JSON (`generated`, `shows`, `source`). |
| `/.netlify/functions/item-image?id=…&v=…` | The image the app stored for one item, for items the inventory feed lists and no others. Anything else is a bare 404. |

Shared code is in `netlify/lib/` (outside this folder so Netlify does not publish it as a function):
`turso.js` picks the database and runs queries; `public-items.js` is the one rule for "this item is public", used by both the feed and the image function.

## Which database the site reads

Set in Netlify under Project configuration > Environment variables. Values are never written in this repo.

| Variable | Needed | Meaning |
| --- | --- | --- |
| `DEN_SOURCE` | optional | `legacy` (default when unset) or `platform`. |
| `TURSO_URL`, `TURSO_TOKEN` | when reading legacy, or legacy images | The desktop app's cloud database. Already set. |
| `DEN_PLATFORM_URL`, `DEN_PLATFORM_TOKEN` | when `DEN_SOURCE=platform` | The platform app's cloud database. **The token must be read-only** (`turso db tokens create <database> --read-only`). |
| `DEN_IMAGE_SOURCE` | optional | Where slab images come from. Defaults to `DEN_SOURCE`. Set to `legacy` together with `DEN_SOURCE=platform` to list the platform's inventory while serving the images already in the legacy cloud. |

If `DEN_SOURCE=platform` and the platform variables are missing, every function answers 500 with a message naming the variables. It never falls back to legacy: after the cutover the legacy cloud stops changing, and a stale feed that looks fine is worse than an error.

Why `DEN_IMAGE_SOURCE` exists: the platform app does not send its `item_images` table to its cloud yet (`UNSYNCED_TABLES` in the platform's `packages/schema/src/triggers.ts`). Until it does, the platform cloud has no images, and `DEN_IMAGE_SOURCE=legacy` keeps the slabs that already have one showing. Slabs added after the cutover have no image in either place and fall back as before.

## Switching to the platform database

1. Deploy this code with no new variables. Nothing changes except that slab images start coming from the database. Check `/.netlify/functions/inventory` ends with `"source":"legacy","image_source":"legacy"`.
2. After the cutover, create a read-only token for the platform database.
3. In Netlify add `DEN_PLATFORM_URL`, `DEN_PLATFORM_TOKEN`, `DEN_IMAGE_SOURCE` = `legacy`, and last `DEN_SOURCE` = `platform`. Leave `TURSO_URL` and `TURSO_TOKEN` in place.
4. Trigger a deploy (Deploys > Trigger deploy). Functions only see new variables after a deploy.
5. Open `/.netlify/functions/inventory` and `/.netlify/functions/schedule` directly. Both must say `"source":"platform"`, and the counts and shows must look right. Check the function URLs, not only the pages: when the schedule function fails, the pages quietly show the old static `schedule.json`.
6. To switch back: set `DEN_SOURCE` to `legacy` (or delete it) and trigger a deploy.

When the platform app starts syncing `item_images`, delete `DEN_IMAGE_SOURCE` and deploy.

## Caching and cost

- The inventory feed is cached by the CDN for 20 seconds, the schedule for 5 minutes. One uncached feed request is one function call and one database round trip (two when `DEN_IMAGE_SOURCE` differs from `DEN_SOURCE`).
- An image URL includes the stored size (`v=`), so a replaced image gets a new URL. Each URL is cached for a year by the CDN (shared between edge locations) and by the browser. The first request for an image after a deploy is one function call and one database read (two in the mixed mode); after that, none. A deploy clears the CDN copy.
- An item that is hidden or sold stops being served by the function at once, but a copy already cached at the CDN stays reachable by its exact URL until the next deploy.

## Tests

No dependencies, no network, no credentials. `fetch` is replaced by a stand-in for Turso's HTTP API that runs the functions' real SQL against small in-memory databases (Node's built-in `node:sqlite`, Node 22.13 or later).

```
node --test "netlify/functions/test/*.test.mjs"
```

`test/fixtures/legacy-baseline.json` is the output of the functions as they were before the platform change (commit 37982b1), for the synthetic legacy fixture. The tests hold the legacy output to it.
