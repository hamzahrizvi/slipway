# Put the demo online on Render and Neon

This makes two things, both on free plans and without a card: a web service named `slipway` at Render, and a project
named `slipway` at Neon for its database. The settings are in [`render.yaml`](../render.yaml). Every step below works
on these two only. When a screen names anything else, stop there. Not tried on the real accounts yet.

## Put it online (about 15 minutes)

1. **Neon**, New Project: name `slipway`, Postgres 18, region AWS Europe (Frankfurt), the city the server is in. The
   region cannot be changed later. Leave the other services off. An empty project you already made for Slipway will do;
   in another city it works too, only slower.
2. In that project press Connect, turn **Connection pooling off** and copy the connection string. It holds a password:
   paste it in step 4 and nowhere else.
3. **Render**, New > Blueprint: connect the repository `hamzahrizvi/slipway`, branch `main`, Blueprint name `slipway`.
   When Render asks GitHub for access, add this repository and leave what is already there.
4. Read the list Render shows. It must say that it creates **one** web service, `slipway`, on the Free plan, and
   nothing more. If it finds something in the workspace that matches, let it make a new one and never take over the old.
   Paste the string from step 2 at `DATABASE_URL_ADMIN`. Render makes `APP_DB_PASSWORD` itself. The two test keys go at
   `STRIPE_SECRET_KEY` (a sandbox's, `sk_test_...`) and `HUBSPOT_TOKEN`. Left empty, it is the demo alone.
5. Press Deploy Blueprint. When the log of `slipway` says `listening on`, open the address at the top of its page.
6. In the settings of the Blueprint set **Auto Sync to No**: Render applies a changed `render.yaml` before our checks have run.
7. In the settings of the service `slipway` copy the **Deploy Hook**. On GitHub, in the repository: Settings > Secrets and
   variables > Actions > New repository secret, name `RENDER_DEPLOY_HOOK`. It is a password: paste it nowhere else.

Render asks for the keys only this once. To add or change one later: service `slipway`, Environment, then save and deploy.

## Which of Neon's two addresses, and who signs in

**The direct one, without `-pooler` in its name.** The server creates its tables through this address at every start, and
Neon says to use a direct connection for that. It then keeps at most 10 connections of its own, 20 during an update,
where about 105 fit. The pooler is for many short connections, which this server does not make.

The string holds Neon's owner role, which sees past the walls between customers. The server uses it at the start only,
to create the tables and to give the role `slipway_app` the password that Render made. Then it signs the owner out and
does all its work as `slipway_app`, at the same address. Never set `DATABASE_URL` to the owner's string.

## Check afterwards

1. On the page, finish Go-live, then take a payment on Break it: it becomes In sync.
2. While that page is open, run this in Neon's SQL Editor. It must list `slipway_app` with `false`. The owner, and
   perhaps roles of Neon's own, are there because of the editor and of Neon, not of the server.

   ```sql
   select distinct usename, rolbypassrls from pg_stat_activity join pg_roles on rolname = usename
   where datname = current_database();
   ```
3. In Git Bash, send 90 changes at once, each with made-up addresses. Without a cookie they change nothing.

   ```bash
   SITE=https://<the address of the demo, without a slash at the end>
   for i in $(seq 90); do curl -s -o /dev/null -w '%{http_code}\n' -X POST -H "X-Forwarded-For: 192.0.2.$i" \
     -H "X-Visitor-Address: 192.0.2.$i" "$SITE/api/lab/customers" & done | sort | uniq -c
   ```

   About 30 answers are 401 and the rest 429 (up to 60 are 401 when a new ten seconds began meanwhile). Then once more
   with only `-H "CF-Connecting-IP: 192.0.2.$i"`: the same, or 403 for all of them. Ninety times 401 means that it failed.
4. Give the first command again and again, and meanwhile take a payment in the demo on a phone on mobile data. It must
   go through, and not say "Too many changes".
5. Render shows Free for `slipway`, and Neon shows the Free plan. Both billing pages show no cost.

**What only these checks can tell.** Render says that every request passes through Cloudflare, and Cloudflare says that it
writes the visitor's address into `CF-Connecting-IP`. Render's pages do not say that this header reaches the server,
what becomes of a made-up one, or whether a made-up `X-Forwarded-For` is kept (the server does not read it). If check 3
or 4 fails, change the line `value: cf-connecting-ip` in `render.yaml` to `value: ""`. Once that commit's checks have passed,
press Manual sync on the page of the Blueprint. All visitors then share one limit.

## Updates

- **By themselves:** each commit on `main` whose checks passed goes online. The job `online` of its run on GitHub asks Render
  for it, and is red when Render refuses. Only a changed `render.yaml` waits for you: press Manual sync on the Blueprint.
- **An update ends the visits under way.** The old server works until the new one answers. Within ten seconds after that the
  page says "This demo has ended and its customers were deleted. A new one has started", and the visitor begins again.
  With 15 updates spread over a day that cuts short about one in ten visits of ten minutes; with one a day, one in 140.
- **Back to an earlier commit:** on GitHub, Actions > ci, open the run of that commit (up to 30 days old), and at its job
  `online` press Re-run. Or at Render: service `slipway`, Deploys, Rollback beside it (up to 7 days). The next commit on
  `main` goes online again all the same: to stay with the old one, stop the updates after it, or revert the commit on `main`.
- **Stop the updates:** delete the secret `RENDER_DEPLOY_HOOK` on GitHub. Commits are still checked and kept, and the job says
  "Not put online". To update by hand: service `slipway`, Manual Deploy > Deploy latest reference.

## Take it down, and put it back

- **Stop the updates first,** as above, or every commit on `main` gets a red run.
- **For a while:** service `slipway`, Settings, Suspend. To put it back: Resume.
- **For good:** 1. At Render disconnect the Blueprint `slipway` first, or it makes the service again. 2. Delete the
  service `slipway`. 3. In Neon delete the project from step 1 if nothing but Slipway is in it: Settings > General. Neon
  can bring it back for 7 days. Nothing of value is lost: every customer in it is invented.
- **To put it back:** steps 1 to 7 again. The address can be another one than before.

The demo sleeps after 15 minutes without a visitor, and the next one waits about a minute. The free hours (750 a month)
and the free traffic are counted for the whole Render workspace, so other things in it share them.
