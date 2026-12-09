// A POST over node:http. Unlike fetch, it sets no timeout of its own while
// waiting for a reply's headers, which a long non-streamed model reply needs;
// the caller's signal bounds it.

import { request } from "node:http";
import type { Post } from "../src/model.ts";

export const httpPost: Post = (url, body, signal) =>
  new Promise((resolve, reject) => {
    const req = request(url, { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) }, signal }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });
