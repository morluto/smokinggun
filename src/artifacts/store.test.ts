import {mkdtemp, readFile, rm, symlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {expect, it, onTestFinished} from "vitest";
import {storeArtifact, storeArtifactBytes} from "./store.js";

async function temporaryStore() {
  const root = await mkdtemp(join(tmpdir(), "smokinggun-artifact-store-"));
  onTestFinished(() => rm(root, {recursive: true, force: true}));
  return {root, source: join(root, "report.json"), store: join(root, "store")};
}

it("stores regular artifacts by digest and rejects symlink inputs", async () => {
  const {root, source, store} = await temporaryStore();
  await writeFile(source, "{}", "utf8");
  const first = await storeArtifact(source, store);
  const second = await storeArtifact(source, store);
  expect(first).toEqual(second);
  expect(first.reference).toBe(`artifact://sha256/${first.digest}`);
  expect(first.path).toBe(join(store, "sha256", first.digest));
  expect(await readFile(first.path, "utf8")).toBe("{}");
  const link = join(root, "link.json");
  await symlink(source, link);
  await expect(storeArtifact(link, store)).rejects.toThrow(/regular, non-symlink/);
});

it("rejects an existing artifact path whose bytes do not match its digest", async () => {
  const {source, store} = await temporaryStore();
  await writeFile(source, "expected", "utf8");
  const expected = await storeArtifact(source, store);
  await writeFile(expected.path, "corrupt!", "utf8");
  await expect(storeArtifact(source, store)).rejects.toThrow(/does not match its digest/);
});

it("stores the exact bytes already accepted by a command boundary", async () => {
  const {store} = await temporaryStore();
  const stored = await storeArtifactBytes("report.json", Buffer.from("validated", "utf8"), store);
  expect(await readFile(join(store, "sha256", stored.digest), "utf8")).toBe("validated");
});
