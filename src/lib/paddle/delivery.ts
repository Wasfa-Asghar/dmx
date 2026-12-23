import { randomBytes } from "node:crypto";
import { resolve4 } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIPv4 } from "node:net";
import { callback, signingKey } from "./protocol";
import {
  check,
  sign,
  equal,
  now,
  unseal,
  validUrl,
  type Client,
  type Order,
  type Urls,
} from "./core";
const blocked = new BlockList();
for (const cidr of [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
  "168.63.129.16/32",
]) {
  const [ip, bits] = cidr.split("/");
  blocked.addSubnet(ip, Number(bits));
}
export const routable = (ip: string) => isIPv4(ip) && !blocked.check(ip);
export function destinations(o: Order, c: Client) {
  signingKey(c); // Recheck the current selling scope before returning or notifying.
  const urls = unseal<Urls>("urls:" + o.client + ":" + o.client_order, o.urls);
  if (
    !c.active ||
    urls.callback_url !== c.callback ||
    !Object.values(urls).every((u) => validUrl(u, c.origin))
  )
    throw Error("Inactive or changed store");
  return urls;
}
export async function send(o: Order, c: Client): Promise<string> {
  try {
    const u = new URL(destinations(o, c).callback_url);
    const { body, headers } = callback(o, signingKey(c));
    return await postStore(u, body, headers, (data) =>
      data?.ok === true ? "Delivered" : "Invalid acknowledgment",
    );
  } catch {
    return "Delivery unavailable";
  }
}

// Resolve and pin a public IPv4 address for both verification and delivery.
// Only an authenticated administrator can trigger this check, never a health request.
export async function verifyStore(c: Client) {
  const key = signingKey(c);
  const nonce = randomBytes(32).toString("hex"),
    ts = String(now());
  const body = JSON.stringify({ origin: c.origin, nonce });
  const result = await postStore(
    new URL(c.origin + "/?rest_route=/invoicex/v1/verify"),
    body,
    {
      "Content-Type": "application/json",
      "X-PRP-Time": ts,
      "X-PRP-Signature": sign(key, ["verify", ts, body].join("\n")),
    },
    (data) => {
      const pin = data?.pin;
      return typeof pin === "string" &&
        /^[0-9a-f]{64}$/.test(pin) &&
        typeof data.signature === "string" &&
        equal(
          data.signature,
          sign(key, ["verified", c.origin, nonce, pin].join("\n")),
        )
        ? pin
        : "Invalid proof";
    },
  );
  check(
    /^[a-f0-9]{64}$/.test(result),
    "verification",
    "Could not verify the plugin at this website. Check HTTPS, the shared secret and the verify route, then try again.",
    409,
  );
  return result;
}

async function postStore(
  u: URL,
  body: string,
  headers: Record<string, string>,
  accept: (data: Record<string, unknown>) => string,
): Promise<string> {
  try {
    const addresses = await Promise.race([
      resolve4(u.hostname),
      new Promise<string[]>((_, reject) => {
        const timer = setTimeout(() => reject(Error()), 2500);
        timer.unref();
      }),
    ]);
    if (!addresses.length || !addresses.every(routable))
      return "Blocked DNS destination";
    // Connect to the verified address directly. SNI and certificate validation use the registered host.
    return await new Promise<string>((resolve, reject) => {
      const req = request(
        {
          hostname: addresses[0],
          servername: u.hostname,
          port: 443,
          path: u.pathname + u.search,
          method: "POST",
          agent: false,
          rejectUnauthorized: true,
          signal: AbortSignal.timeout(9000),
          headers: {
            ...headers,
            Host: u.hostname,
            "Content-Length": Buffer.byteLength(body),
          },
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.destroy();
            resolve("HTTP " + res.statusCode);
            return;
          }
          let s = "";
          res.setEncoding("utf8");
          res.on("error", reject).on("data", (chunk) => {
            s += chunk;
            if (s.length > 8192) {
              res.destroy();
              resolve("Oversized response");
            }
          });
          res.on("end", () => {
            try {
              resolve(accept(JSON.parse(s)));
              return;
            } catch {}
            resolve("Invalid acknowledgment");
          });
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  } catch {
    return "Delivery unavailable";
  }
}
