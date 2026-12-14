// @vitest-environment jsdom
/**
 * A mask covers the `value` and `label` of an `<option>`, the `label` of an `<optgroup>` and the `value` of a `<data>`
 * element like the other attributes that hold what a person wrote, in a snapshot and after a change, and nothing wider.
 * Same harness as masked-attributes.test.ts: fetch stubbed, fake clock, rrweb loaded through the real dynamic import.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const DSN = "https://ingest.example.test/api/overseer";
const REPLAY_URL = `${DSN}/replay`;

type Call = { url: string; init: RequestInit; body: any; raw: string };
let calls: Call[];

const replayCalls = () => calls.filter((c) => c.url === REPLAY_URL);
const allReplayText = () => replayCalls().map((c) => c.raw).join("\n");

beforeEach(() => {
  calls = [];
  vi.resetModules();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const raw = String(init.body);
      let body: any;
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
      calls.push({ url, init, raw, body });
      return new Response(JSON.stringify({ stored: true }), { status: 202 });
    }),
  );
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

afterEach(async () => {
  const replay = await import("../index");
  replay.stopReplay();
  const overseer = await import("../../overseer/index");
  overseer.close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const settle = async () => {
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(0);
};

/** Records a session: `setup` runs before the recorder starts, `act` after its first snapshot; returns what was uploaded. */
async function record(setup: () => void, act: () => void = () => {}) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
  setup();
  const overseer = await import("../../overseer/index");
  const replay = await import("../index");
  overseer.init({ dsn: DSN, clientKey: "osk_test", environment: "production", release: "1.2.3", replaysSessionSampleRate: 1 });
  replay.startReplay({ privacy: {} } as never);
  await settle();
  act();
  await vi.advanceTimersByTimeAsync(0);
  document.body.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  await vi.advanceTimersByTimeAsync(30_000);
  return allReplayText();
}

const leaked = (text: string, secrets: string[]) => secrets.filter((s) => text.includes(s));

describe("option, optgroup and data values under a mask", () => {
  it("masks the value and label of an option in the snapshot and after a change, and its text as before", async () => {
    const text = await record(
      () => {
        document.body.innerHTML = `<div data-private><select><option id="snap" value="snapvalue-aaa" label="snaplabel-bbb">snaptext-ccc</option><option id="later" value="x" label="y">z</option></select></div>`;
      },
      () => {
        document.getElementById("later")!.setAttribute("value", "changedvalue-ddd");
        document.getElementById("later")!.setAttribute("label", "changedlabel-eee");
      },
    );
    expect(leaked(text, ["snapvalue-aaa", "snaplabel-bbb", "snaptext-ccc", "changedvalue-ddd", "changedlabel-eee"])).toEqual([]);
    expect(text).toContain(`"value":"${"*".repeat(13)}"`);
    expect(text).toContain(`"label":"${"*".repeat(13)}"`);
    expect(text).toContain(`"value":"${"*".repeat(16)}"`);
    expect(text).toContain(`"label":"${"*".repeat(16)}"`);
  });

  it("masks the label of an optgroup in the snapshot and after a change", async () => {
    const text = await record(
      () => {
        document.body.innerHTML = `<div data-private><select><optgroup id="snap" label="snapgroup-aaa"></optgroup><optgroup id="later" label="y"></optgroup></select></div>`;
      },
      () => {
        document.getElementById("later")!.setAttribute("label", "changedgroup-bbb");
      },
    );
    expect(leaked(text, ["snapgroup-aaa", "changedgroup-bbb"])).toEqual([]);
    expect(text).toContain(`"label":"${"*".repeat(13)}"`);
    expect(text).toContain(`"label":"${"*".repeat(16)}"`);
  });

  it("masks the value of a data element in the snapshot and after a change", async () => {
    const text = await record(
      () => {
        document.body.innerHTML = `<div data-private><data id="snap" value="snapdata-aaa">t</data><data id="later" value="y">t</data></div>`;
      },
      () => {
        document.getElementById("later")!.setAttribute("value", "changeddata-bbb");
      },
    );
    expect(leaked(text, ["snapdata-aaa", "changeddata-bbb"])).toEqual([]);
    expect(text).toContain(`"value":"${"*".repeat(12)}"`);
    expect(text).toContain(`"value":"${"*".repeat(15)}"`);
  });

  it("uploads the same four outside any mask unchanged", async () => {
    const text = await record(() => {
      document.body.innerHTML = `<select><optgroup label="opengroup-aaa"><option value="openvalue-bbb" label="openlabel-ccc">t</option></optgroup></select><data value="opendata-ddd">t</data>`;
    });
    for (const kept of ["opengroup-aaa", "openvalue-bbb", "openlabel-ccc", "opendata-ddd"]) expect(text).toContain(kept);
  });

  it("leaves the other attributes of option, optgroup and data as written", async () => {
    const text = await record(() => {
      document.body.innerHTML =
        `<div data-private><select><optgroup id="g-keep" class="c-keep" disabled label="l"><option id="o-keep" class="oc-keep" disabled data-extra="d-keep" value="v">t</option></optgroup></select>` +
        `<data id="dt-keep" class="dc-keep" data-extra="dd-keep" value="v">t</data></div>`;
    });
    for (const kept of ["g-keep", "c-keep", "o-keep", "oc-keep", "d-keep", "dt-keep", "dc-keep", "dd-keep"]) expect(text).toContain(kept);
    expect(text).toContain(`"disabled":""`);
  });

  it("leaves the value of an li and a meter as written: a number", async () => {
    const text = await record(() => {
      document.body.innerHTML = `<div data-private><ol><li value="3">t</li></ol><meter value="0.4" min="0" max="1">t</meter></div>`;
    });
    expect(text).toContain(`"value":"3"`);
    expect(text).toContain(`"value":"0.4"`);
  });

  it("still masks the value of a button", async () => {
    const text = await record(() => {
      document.body.innerHTML = `<div data-private><button value="buttonvalue-aaa">t</button></div>`;
    });
    expect(leaked(text, ["buttonvalue-aaa"])).toEqual([]);
    expect(text).toContain(`"value":"${"*".repeat(15)}"`);
  });

  it("masks exactly the named pairs: the value of an optgroup and the label of a data element stay as written", async () => {
    const pairs: Array<[string, string, boolean]> = [
      ["option", "value", true],
      ["option", "label", true],
      ["optgroup", "label", true],
      ["optgroup", "value", false],
      ["data", "value", true],
      ["data", "label", false],
    ];
    const tags = ["option", "optgroup", "data"];
    const text = await record(
      () => {
        const root = document.createElement("div");
        root.setAttribute("data-private", "");
        for (const stage of ["snap", "later"]) {
          for (const tag of tags) {
            const el = document.createElement(tag);
            el.id = `${stage}-${tag}`;
            if (stage === "snap") for (const [t, attr] of pairs) if (t === tag) el.setAttribute(attr, `snap-${tag}-${attr}-secret`);
            root.appendChild(el);
          }
        }
        document.body.appendChild(root);
      },
      () => {
        for (const [tag, attr] of pairs) document.getElementById(`later-${tag}`)!.setAttribute(attr, `changed-${tag}-${attr}-secret`);
      },
    );
    for (const [tag, attr, masked] of pairs) {
      for (const stage of ["snap", "changed"]) {
        const value = `${stage}-${tag}-${attr}-secret`;
        if (masked) expect(text, `${tag} ${attr} ${stage}`).not.toContain(value);
        else expect(text, `${tag} ${attr} ${stage}`).toContain(value);
      }
    }
  });

  it("a tag that is named like an object property is not a table lookup: the rest of the snapshot is still masked", async () => {
    const text = await record(() => {
      const root = document.createElement("div");
      root.setAttribute("data-private", "");
      root.innerHTML = `<p>textsecret-aaa</p><select><option value="optionsecret-bbb">t</option></select>`;
      for (const tag of ["constructor", "__proto__"]) {
        const el = document.createElement(tag);
        el.setAttribute("value", `${tag}-value-secret`);
        el.setAttribute("label", `${tag}-label-secret`);
        root.appendChild(el);
      }
      document.body.appendChild(root);
    });
    // a lookup that threw would let the whole snapshot through as the page wrote it, so the masked text and the option's value are the check
    expect(leaked(text, ["textsecret-aaa", "optionsecret-bbb"])).toEqual([]);
    for (const kept of ["constructor-value-secret", "constructor-label-secret", "__proto__-value-secret", "__proto__-label-secret"]) expect(text).toContain(kept);
  });
});
