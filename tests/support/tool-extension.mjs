const local = { id: "local-tools" };
const registered = { id: "registered-tools" };
export default {
  apiVersion: 1,
  id: "fixture-tools",
  version: "2",
  plugins: [{
    id: "fixture-local-tools", version: "2", provides: [local], activate(host) {
      host.provide(local, {
        definitions: () => [],
        execute() { throw new Error("No local tool is registered in the fixture"); },
      });
    },
  }, {
    id: "fixture-read-tool", version: "2", contributes: [registered], activate(host) {
      host.contribute(registered, {
        definitions: () => [{ name: "read_fixture", version: "2", description: "Read a fixture value.", effect: "read",
          parameters: { type: "object", properties: {}, additionalProperties: false } }],
        async execute() { return { content: "output from extension tool" }; },
      });
    },
  }],
};
