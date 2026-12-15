// Reading a space's checkout from Git, with no view state.
import { exec } from "herdr";

const basename = (path) => path.replace(/\/+$/, "").split("/").pop();

// The first terminal defines a space's checkout, not whichever pane is focused.
// Pass a panes() snapshot: each API call copies the full pane list.
export function spaceFolder(space, paneList) {
  const tabIDs = new Set((space.tabs ?? []).map((tab) => tab.id));
  return paneList.find((pane) => tabIDs.has(pane.tab) && pane.cwd)?.cwd || space.folder;
}

export const checkoutKey = (space, paneList) =>
  JSON.stringify([space.machine ?? null, spaceFolder(space, paneList)]);

// Branch and repository, or null if this isn't a repository.
// Throws when Git couldn't be asked, so the caller keeps what it knew.
export async function readCheckout(cwd, on) {
  const metadata = await exec(
    "git",
    ["rev-parse", "--show-toplevel", "--path-format=absolute", "--git-common-dir"],
    { cwd, on },
  );
  if (metadata.code !== 0) {
    if (/not a git repository/i.test(metadata.stderr)) return null;
    throw new Error("Cannot read repository metadata");
  }
  const [top, repo] = metadata.stdout.trimEnd().split("\n");
  if (!top || !repo) throw new Error("Cannot read repository metadata");
  const head = await exec("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd, on });
  if (head.code !== 0 && head.code !== 1) throw new Error("Cannot read checkout branch");
  const checkout = head.code === 0 ? { branch: head.stdout.trim() } : await detachedHead(cwd, on);
  return {
    ...checkout,
    name: repo.endsWith("/.git")
      ? basename(repo.slice(0, -5))
      : basename(repo).replace(/\.git$/, ""),
    repo: JSON.stringify([on, repo]),
    linked: repo !== `${top}/.git`,
  };
}


// During a rebase Git detaches HEAD while retaining the original branch name
// in the per-worktree operation directory. Other detached HEADs describe a commit.
async function detachedHead(cwd, on) {
  const options = { cwd, on };
  const gitPaths = await exec("git", ["rev-parse", "--path-format=absolute",
    "--git-path", "rebase-merge/head-name", "--git-path", "rebase-apply/head-name"], options);
  if (gitPaths.code !== 0) throw new Error("Cannot read checkout operation");
  const paths = gitPaths.stdout.trim().split("\n");
  if (paths.length === 2 && paths.every(path => path.startsWith("/"))) {
    const saved = await exec("cat", paths, options);
    const branch = /^refs\/heads\/(\S+)$/.exec(saved.stdout?.trim() ?? "");
    if (branch) return { branch: branch[1], rebasing: true };
  }
  const commit = await exec("git", ["rev-parse", "--short", "HEAD"], options);
  if (commit.code !== 0 || !/^[0-9a-f]{4,64}$/i.test(commit.stdout.trim()))
    throw new Error("Cannot read detached HEAD");
  return { branch: null, detached: commit.stdout.trim() };
}
