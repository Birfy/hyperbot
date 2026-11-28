export default {
  apiVersion: 1,
  id: "fixture-tools",
  version: "2",
  localTools: {
    definitions: () => [],
    execute() { throw new Error("No local tool is registered in the fixture"); },
  },
  toolProviders: [{
    definitions: () => [{ name: "read_fixture", version: "2", description: "Read a fixture value.", effect: "read",
      parameters: { type: "object", properties: {}, additionalProperties: false } }],
    async execute() { return { content: "output from extension tool" }; },
  }],
};
