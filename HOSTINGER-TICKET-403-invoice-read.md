**Subject:** 403 Forbidden returned by the edge, not by our application — POST /api/invoice-read

---

**Site:** lemonchiffon-finch-880646.hostingersite.com
**Plan type:** Node.js application (application root `server/`, deployed from GitHub branch `hostinger-deploy`)

---

### What happens

A `multipart/form-data` POST to `/api/invoice-read`, made by a signed-in user
from a browser, is answered with **HTTP 403** whose body is a generic HTML
page reading:

> 403 Forbidden — Access to this resource on the server is denied!

This is a file-upload endpoint. The same user, in the same session, can use
every other part of the site normally.

### The decisive test

Same signed-in user, same session, same endpoint, seconds apart. The only
difference between the two requests is the multipart body:

**A — POST /api/invoice-read with NO body**

```
400  application/json; charset=utf-8
{"error":{"message":"Upload a PDF, image, CSV or Excel file."}}
```

That is our application answering. The request passed your edge, reached our
Node process, cleared authentication and our permission layer, and was handled
by our route.

**B — POST /api/invoice-read with a multipart/form-data file attached**

```
403  text/html
403 Forbidden - Access to this resource on the server is denied!
```

Authentication, session, cookies, path, method and Origin are identical in both.
Only the multipart body differs. A request our application answers normally
becomes a 403 purely by attaching a file, which places the decision at the edge
and points at a rule matching the upload body.

### Why we believe this is not our application

Our Node application never emits HTML. Every error it produces is JSON in a
fixed shape:

```json
{"error":{"message":"...","code":"...","requestId":"..."}}
```

The 403 body contains no JSON, no `code` and no `requestId`. In the browser's
network tab the parsed `code` and `requestId` are both empty strings, which
cannot happen for any response our code generates.

We also confirmed the route itself is reachable. Calling the **same URL** with
curl from outside, with a `multipart/form-data` body of ~200 KB, returns our
application's own JSON:

```
POST https://lemonchiffon-finch-880646.hostingersite.com/api/invoice-read
  -> 401  application/json; charset=utf-8
  -> {"error":{"message":"Please sign in to continue.","code":"auth_required"}}
```

That is the correct response for a request with no valid session, and it
proves the path is routed to our Node process rather than being blocked
outright. We repeated this with and without a 615-character
`Authorization: Bearer` header; both reached the application.

So the endpoint is reachable in general, but the real authenticated browser
upload is refused before it arrives.

### What we have already ruled out

- **Not the path name.** The endpoint was originally `/api/invoice-scan`. We
  renamed it to `/api/invoice-read` and redeployed; the 403 is unchanged.
- **Not request size.** Bodies up to 25 MB pass through to the application.
- **Not the file count, file names, or declared MIME type.** All varied; all
  reached the application.
- **Not the HTTP method, the multipart boundary format, cookies, or header
  bulk.** All varied; all reached the application.
- **Not authentication or the session.** Test A above is made with the same
  session and is answered normally by our application.
- **Not our permission layer.** We traced and tested the authentication and
  module-permission middleware this route passes through, and added automated
  tests covering it. Running the identical request against the same code on a
  local server returns our application's JSON, never a 403.

### What we are asking

1. Please identify which edge rule is matching this request — a WAF /
   `mod_security` rule, a ProxyPass or upload restriction, or an `hcdn` edge
   rule — and tell us the **rule ID** and what in the request triggers it.
2. Please whitelist or disable that rule for `POST /api/invoice-read` on this
   domain, or tell us what we must change in the request so it is not matched.
3. If you need to correlate against your logs, we can reproduce on demand and
   supply the `x-hcdn-request-id` from a blocked response, along with an exact
   timestamp. Please tell us which you need and we will send it immediately.

We have not changed any upload limit or security setting ourselves, and we are
not asking for security to be reduced site-wide — only for this one
application endpoint to reach our Node process as the rest of the API already
does.
