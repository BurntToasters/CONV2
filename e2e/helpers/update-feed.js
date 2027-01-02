// Loopback update feed for the app's own updater: a real check and a download
// that never completes, so a cancel always lands mid-transfer.

import fs from "node:fs";
import http from "node:http";
import { browser } from "@wdio/globals";

const PUBKEY = JSON.parse(
  fs.readFileSync(
    new URL("../../src-tauri/tauri.conf.json", import.meta.url),
    "utf8",
  ),
).plugins.updater.pubkey;
const TOTAL_BYTES = 64 * 1024 * 1024;

export async function startUpdateFeed() {
  const feed = { offer: true, checks: 0, downloads: [] };
  const server = http.createServer((request, response) => {
    if (request.url.startsWith("/latest.json")) {
      feed.checks += 1;
      if (!feed.offer) {
        response.writeHead(204).end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          version: "99.0.0",
          url: `${feed.origin}/update.bin`,
          // Checked only after a full download, which never happens here.
          signature: "unused",
        }),
      );
      return;
    }
    const download = { closed: false };
    feed.downloads.push(download);
    response.writeHead(200, { "content-length": TOTAL_BYTES });
    response.write(Buffer.alloc(1024 * 1024));
    const trickle = setInterval(
      () => response.write(Buffer.alloc(32 * 1024)),
      200,
    );
    response.on("close", () => {
      clearInterval(trickle);
      download.closed = true;
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  feed.origin = `http://127.0.0.1:${server.address().port}`;
  feed.close = () => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  };
  return feed;
}

/** Point the E2E build's updater at `feed`, or mark it unpackaged again. */
export async function configureUpdater(feed, { isPackaged }) {
  const error = await browser.executeAsync(
    (config, done) => {
      window.__TAURI__.core.invoke("e2e_configure_updater", { config }).then(
        () => done(null),
        (reason) => done(String(reason)),
      );
    },
    {
      endpoint: `${feed.origin}/latest.json`,
      pubkey: PUBKEY,
      isPackaged,
      isFlatpak: false,
      disableCompact: true,
    },
  );
  if (error) throw new Error(`e2e_configure_updater failed: ${error}`);
}
