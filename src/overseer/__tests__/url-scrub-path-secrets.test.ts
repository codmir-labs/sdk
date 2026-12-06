/**
 * A secret-shaped segment of a URL path (a reset code, an invite, a JWT, a long hex or random run) is masked before the URL
 * leaves the process; every other byte of the path stays, and masking twice gives the same text.
 */
import { describe, expect, it } from "vitest";
import { maskPathSecrets, routeFragment, scrubUrl, scrubUrlsIn } from "../url-scrub";

const HEX32 = "abcdef0123456789abcdef0123456789";
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r";
const RANDOM = "Zx8Kq2Lm9Pa4Rt7Vw1Yb3Nc5Hd6Jf0Gs";

describe("a path parameter after a semicolon", () => {
  it("is cut like the query, in scrubUrl and maskPathSecrets", () => {
    expect(scrubUrl("https://shop.example.com/cart;jsessionid=1A2B3C4D5E6F7A8B9C0D?x=1")).toBe("https://shop.example.com/cart");
    expect(scrubUrl("https://shop.example.com/a;v=1/b")).toBe("https://shop.example.com/a/b");
    expect(maskPathSecrets("/a;v=1/b;w=2/c")).toBe("/a/b/c");
    expect(maskPathSecrets("/cart;jsessionid=1A2B3C4D5E6F7A8B9C0D")).toBe("/cart");
    expect(scrubUrl("/cart;jsessionid=1A2B3C4D5E6F7A8B9C0D?x=1")).toBe("/cart");
  });
  it("cuts at the first semicolon when a segment has two parameters", () => {
    expect(scrubUrl("https://shop.example.com/cart;jsessionid=1A2B3C4D5E6F7A8B9C0D;lang=en/items")).toBe("https://shop.example.com/cart/items");
  });

  it("leaves a URL without a semicolon, and a semicolon in the query, as they were", () => {
    expect(scrubUrl("https://shop.example.com/a/b/c")).toBe("https://shop.example.com/a/b/c");
    expect(scrubUrl("https://shop.example.com/a?x=1;y=2")).toBe("https://shop.example.com/a");
    expect(scrubUrl("https://shop.example.com/a?x=1;y=2")).not.toContain("x=");
  });

  it("is cut before the one-time-link rule reads the segment", () => {
    expect(maskPathSecrets("/invite;x=1/X7K2P9")).toBe("/invite/[token]");
    expect(maskPathSecrets("/invite/X7K2P9;jsessionid=1")).toBe("/invite/[token]");
  });

  it("is cut in a URL that cannot be parsed too", () => {
    expect(scrubUrl("http://[bad/cart;jsessionid=1A2B3C4D5E6F7A8B9C0D?x=1")).not.toContain("jsessionid");
  });
});

describe("maskPathSecrets", () => {
  it("a segment after /reset/ is masked, the rest of the path stays", () => {
    expect(maskPathSecrets(`/reset/${HEX32}`)).toBe("/reset/[hex]");
    expect(maskPathSecrets(`/account/reset/${HEX32}/done`)).toBe("/account/reset/[hex]/done");
    expect(scrubUrl(`https://app.example.com/reset/${HEX32}?x=1`)).toBe("https://app.example.com/reset/[hex]");
  });

  it("each shape", () => {
    expect(maskPathSecrets(`/a/${JWT}/b`)).toBe("/a/[jwt]/b");
    expect(maskPathSecrets(`/a/${"0123456789abcdefABCDE"}`)).toBe("/a/[hex]"); // 21 hex digits
    expect(maskPathSecrets(`/a/${"0123456789abcdefABCD"}`)).toBe("/a/0123456789abcdefABCD"); // 20 stay
    expect(maskPathSecrets(`/a/${RANDOM}`)).toBe("/a/[secret]");
    expect(maskPathSecrets("/a/Zx8Kq2Lm9Pa4Rt7Vw1Yb3Nc5H")).toBe("/a/[secret]"); // 25
    expect(maskPathSecrets("/a/Zx8Kq2Lm9Pa4Rt7Vw1Yb3Nc5")).toBe("/a/Zx8Kq2Lm9Pa4Rt7Vw1Yb3Nc5"); // 24
    expect(maskPathSecrets("/a/Zx_Kq-Lm+Pa=Rt_Vw-Yb+Nc=Hd")).toBe("/a/Zx_Kq-Lm+Pa=Rt_Vw-Yb+Nc=Hd"); // no digit
  });

  it("after a one-time-link segment: a UUID, a segment with a digit or one of 16 characters is [token]", () => {
    expect(maskPathSecrets("/invite/X7K2P9")).toBe("/invite/[token]");
    expect(maskPathSecrets("/INVITE/X7K2P9")).toBe("/INVITE/[token]");
    expect(maskPathSecrets("/verify-email/0b0e5f5e-3d6c-4a2b-8c1d-9e8f7a6b5c4d")).toBe("/verify-email/[token]");
    expect(maskPathSecrets("/confirm/abcdefghijklmnop")).toBe("/confirm/[token]");
    expect(maskPathSecrets("/confirm/abcdefghijklmno")).toBe("/confirm/abcdefghijklmno");
    expect(maskPathSecrets("/verify/email")).toBe("/verify/email");
    for (const word of ["reset", "reset-password", "password-reset", "invite", "invites", "invitation", "invitations", "token", "tokens", "verify", "verify-email", "confirm", "activate", "magic", "magic-link", "unsubscribe"]) {
      expect(maskPathSecrets(`/${word}/a1`), word).toBe(`/${word}/[token]`);
    }
    expect(maskPathSecrets("/other/a1")).toBe("/other/a1");
  });

  it("only the segment right after a one-time-link word is judged as its code", () => {
    expect(maskPathSecrets("/invite/X7K2P9/v2/step3")).toBe("/invite/[token]/v2/step3");
    expect(maskPathSecrets("/reset/now/2")).toBe("/reset/now/2");
  });

  it("a shape rule wins over [token]; an already masked segment is kept", () => {
    expect(maskPathSecrets(`/reset/${JWT}`)).toBe("/reset/[jwt]");
    expect(maskPathSecrets("/reset/[token]")).toBe("/reset/[token]");
    expect(maskPathSecrets("/reset/%5Btoken%5D")).toBe("/reset/%5Btoken%5D");
  });

  it("ordinary paths stay as they are", () => {
    for (const p of [
      "/users/42",
      "/docs/getting-started",
      "/blog/2026-11-29-release-notes",
      "/a/abcdefghijklmnopqrstuvwxyzabcd", // a 30-character lowercase slug
      "/projects/0b0e5f5e-3d6c-4a2b-8c1d-9e8f7a6b5c4d",
      "/static/main.3f9a8b7c6d5e4f3a2b1c.js",
      "/a/[secret]/[hex]/[jwt]",
      "/",
      "",
      "//a//b/",
    ]) {
      expect(maskPathSecrets(p), p).toBe(p);
    }
  });

  it("a percent-encoded segment is judged decoded, and a masked one is replaced whole", () => {
    expect(maskPathSecrets("/reset/%58%37K2P9")).toBe("/reset/[token]"); // X7K2P9
    expect(maskPathSecrets(`/a/${RANDOM.slice(0, 10)}%2B${RANDOM.slice(11)}`)).toBe("/a/[secret]"); // a "+" inside
    expect(maskPathSecrets("/a/%E0%A4%A/b%20c")).toBe("/a/%E0%A4%A/b%20c"); // a bad escape: the raw text
    expect(maskPathSecrets("/docs/caf%C3%A9")).toBe("/docs/caf%C3%A9");
  });

  it("masking twice gives the text of masking once", () => {
    for (const p of [`/reset/${HEX32}`, `/a/${JWT}/${RANDOM}`, "/invite/X7K2P9/x", "/users/42", "/reset/%58%37K2P9", "/token/reset/a1b2"]) {
      const once = maskPathSecrets(p);
      expect(maskPathSecrets(once), p).toBe(once);
    }
    const url = `https://h.example/reset/${HEX32}#/invite/X7K2P9`;
    expect(scrubUrl(scrubUrl(url))).toBe(scrubUrl(url));
  });
});

describe("route fragments", () => {
  it("#/reset/<token> and #!/invite/<code> are masked, the prefix stays", () => {
    expect(routeFragment(`#/reset/${HEX32}`)).toBe("#/reset/[hex]");
    expect(routeFragment("#!/invite/X7K2P9")).toBe("#!/invite/[token]");
    expect(scrubUrl(`https://h.example/app#/reset/${HEX32}?x=1`)).toBe("https://h.example/app#/reset/[hex]");
    expect(scrubUrl("https://h.example/app#!/invite/X7K2P9")).toBe("https://h.example/app#!/invite/[token]");
  });
  it("the fragment rules stay: a route is cut as before, a non-route goes", () => {
    expect(routeFragment("#/users/42?tab=keys")).toBe("#/users/42");
    expect(routeFragment("#/access_token=abc&x=1")).toBe("#/access_token");
    expect(routeFragment("#access_token=abc")).toBe("");
    expect(routeFragment("#/settings")).toBe("#/settings");
  });
});

describe("scrubUrl and scrubUrlsIn", () => {
  it("every branch masks the path: absolute, relative with a base, relative, unparseable, in text", () => {
    expect(scrubUrl(`https://h.example/reset/${HEX32}`)).toBe("https://h.example/reset/[hex]");
    expect(scrubUrl(`/reset/${HEX32}?t=1`)).toBe("/reset/[hex]");
    expect(scrubUrl(`../reset/${HEX32}`, "https://h.example/a/b")).toBe("https://h.example/reset/[hex]");
    expect(scrubUrl(`https://u:p@h.example:99999/reset/${HEX32}?t=1`)).toBe("https://h.example:99999/reset/[hex]");
    expect(scrubUrlsIn(`failed: https://h.example/invite/X7K2P9?x=1 end`)).toBe("failed: https://h.example/invite/[token] end");
  });
  it("a host that looks like a secret is kept: only the path is judged", () => {
    expect(scrubUrl(`https://${RANDOM}.example/a`)).toBe(`https://${RANDOM.toLowerCase()}.example/a`);
    expect(scrubUrl(`https://u:p@${RANDOM}:99999/a`)).toBe(`https://${RANDOM}:99999/a`);
  });
});
