const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

// Use the shipped Nostr SDK and the actual Vue methods without mounting Quasar.
const sdk = fs.readFileSync("public/js/nostr.bundle.js", "utf8");
const tools = vm.runInThisContext(sdk + "\nNostrTools");
const source = fs.readFileSync("src/pages/MarketPage.vue", "utf8");
const methods = source.split("  methods: {")[1].split("\n  },\n});")[0];
const factory = new Function(
  "NostrTools",
  "isJson",
  "eventToObj",
  "return ({" + methods + "})",
);

for (const timing of ["before", "after"]) {
  test(
    "AUTH " + timing + " checkout delivers invoice and paid update",
    async () => {
      const privkey = tools.generatePrivateKey();
      const pubkey = tools.getPublicKey(privkey);
      const seller = tools.generatePrivateKey();
      const merchant = tools.getPublicKey(seller);
      const url = "wss://relay.example.com/";
      const events = {};
      let receive, ack, auth;
      const relay = {
        url,
        on(name, cb) {
          events[name] = cb;
        },
        async connect() {
          events.connect();
        },
        auth(event) {
          auth = event;
          return {
            on(name, cb) {
              if (name === "ok") ack = cb;
            },
            off() {},
          };
        },
        sub([filter]) {
          assert.deepEqual(filter["#p"], [pubkey]);
          assert.deepEqual(filter.kinds, [4]);
          return {
            on(name, cb) {
              receive = cb;
            },
          };
        },
      };
      const storage = new Map();
      const data = { relayUrl: url, lastEventAt: 0 };
      const page = {
        ...factory(
          { ...tools, relayInit: () => relay },
          () => true,
          (e) => e,
        ),
        account: { pubkey, privkey },
        relaysData: { test: data },
        markets: [{ opts: { merchants: [merchant] }, relays: [url] }],
        processedEventIds: [],
        orders: {},
        activeOrderId: "test",
        $q: {
          notify: () => () => {},
          localStorage: {
            getItem: (key) => storage.get(key),
            set: (key, v) => storage.set(key, v),
          },
        },
        _queryRelay() {},
        _persistRelaysData() {},
        _persistStallsAndProducts() {},
        _publishEventToRelays: async () => 1,
      };
      for (const [k, v] of Object.entries(page))
        if (typeof v === "function") page[k] = v.bind(page);
      await page._connectToRelay("test");
      if (timing === "before") events.auth("challenge");
      assert.equal(auth, undefined);
      page.activeOrderMerchant = merchant;
      await page._sendOrderEvent({ tags: [["p", merchant]] });
      if (timing === "after") events.auth("challenge");
      await new Promise(setImmediate);
      assert.equal(auth.kind, 22242);
      assert.equal(auth.pubkey, pubkey);
      assert.ok(tools.verifySignature(auth));
      assert.deepEqual(auth.tags, [
        ["relay", url],
        ["challenge", "challenge"],
      ]);
      assert.equal(receive, undefined);
      ack();
      await new Promise(setImmediate);
      async function reply(payload) {
        const content = await tools.nip04.encrypt(
          seller,
          pubkey,
          JSON.stringify({ id: "test", ...payload }),
        );
        const event = tools.finishEvent(
          {
            kind: 4,
            created_at: Math.floor(Date.now() / 1000),
            tags: [["p", pubkey]],
            content,
          },
          seller,
        );
        receive(event);
      }
      const wait = async (predicate) => {
        for (let i = 0; i < 100 && !predicate(); i++)
          await new Promise((r) => setTimeout(r, 10));
        assert.ok(predicate());
      };
      await reply({
        type: 1,
        payment_options: [{ type: "ln", link: "ln-test-invoice" }],
      });
      await wait(
        () => page.qrCodeDialog.data.payment_request === "ln-test-invoice",
      );
      await reply({ type: 2, paid: true, shipped: false });
      await wait(() => page.orders[merchant][0].paid);
      assert.equal(page.qrCodeDialog.show, false);
    },
  );
}
