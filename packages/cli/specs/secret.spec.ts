import { describe, expect, it } from "bun:test";
import { secretValues } from "../src/secret";

describe("kado secret set", () => {
  const never = () => Promise.reject(new Error("no prompt when piped"));

  it("reads one line per field from stdin, in order", async () => {
    expect(
      await secretValues({
        name: "staging-admin",
        fields: ["username", "password"],
        piped: "qa@example.com\nexample-pass\n",
        prompt: never,
      }),
    ).toEqual({ username: "qa@example.com", password: "example-pass" });
  });

  it("asks for each value at a terminal", async () => {
    const asked: Array<string> = [];
    expect(
      await secretValues({
        name: "staging-admin",
        fields: ["username"],
        prompt: async (question) => {
          asked.push(question);
          return "typed";
        },
      }),
    ).toEqual({ username: "typed" });
    expect(asked).toEqual(["username: "]);
  });

  it("refuses bad names, bad fields and missing values", async () => {
    const base = { fields: ["password"], piped: "x", prompt: never };
    await expect(
      secretValues({ ...base, name: "Staging Admin" }),
    ).rejects.toThrow("isn't a secret name");
    await expect(
      secretValues({ ...base, name: "ok", fields: ["Pass Word"] }),
    ).rejects.toThrow("isn't a field name");
    await expect(
      secretValues({ ...base, name: "ok", fields: [] }),
    ).rejects.toThrow("--field");
    await expect(
      secretValues({
        ...base,
        name: "ok",
        fields: ["username", "password"],
        piped: "only-one\n",
      }),
    ).rejects.toThrow("one line per field");
  });
});
