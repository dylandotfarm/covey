/**
 * The links of a forge (#282): the templates a preset gives, and the address
 * of `#N` and `!N` in one project.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readForgeLinks, resolveLinks } from "./links.js";
import { builtinPreset } from "./builtin.js";

test("the built-in GitHub preset links #N on github.com, and on no other host", () => {
  const gh = builtinPreset("github").links;
  assert.deepEqual(resolveLinks(gh, "github.com/dylandotfarm/covey"), { issue: "https://github.com/dylandotfarm/covey/issues/{n}" });
  assert.deepEqual(resolveLinks(gh, "gitlab.com/g/r"), {}, "a literal host links only that host");
  assert.deepEqual(resolveLinks(gh, null), {});
  assert.deepEqual(resolveLinks(gh, "github.com"), {}, "an identity with no path");
});

test("the local forge gives no link, so #N in a local project never opens GitHub", () => {
  assert.deepEqual(builtinPreset("local").links, {});
  assert.deepEqual(resolveLinks(builtinPreset("local").links, "/srv/git/app"), {});
  assert.deepEqual(resolveLinks(builtinPreset("github").links, "/srv/git/app"), {}, "a path is no host");
});

test("{host} and {path} put the project's repository in, and keep {n} for the client", () => {
  const lab = { issue: "https://{host}/{path}/-/issues/{n}", change: "https://{host}/{path}/-/merge_requests/{n}" };
  assert.deepEqual(resolveLinks(lab, "gitlab.example.org/group/sub/repo"), {
    issue: "https://gitlab.example.org/group/sub/repo/-/issues/{n}",
    change: "https://gitlab.example.org/group/sub/repo/-/merge_requests/{n}",
  });
  assert.deepEqual(resolveLinks({ change: "https://{host}/{path}/pulls/{n}" }, "git.example.org/o/r"), { change: "https://git.example.org/o/r/pulls/{n}" });
});

test("a template is read by name, and a wrong one says which", () => {
  assert.deepEqual(readForgeLinks(undefined), {});
  assert.match((readForgeLinks([]) as { error: string }).error, /must hold one object/);
  assert.match((readForgeLinks({ issue: 3 }) as { error: string }).error, /"forge.links.issue": an address is a string/);
});
