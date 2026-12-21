# Helpers defined in every codemode session before the agent's first script.
# The public functions' signatures and docstrings are listed in the
# instructions (see `helperStubs` in src/codemode.ts), so keep each one's
# docstring directly under its `def` line. They are built on the jj functions.
import asyncio
import re


def _root_file(path: str) -> str:
    # An exact repo-relative file. A bare path is a glob fileset, so `[id].tsx`
    # would match `i.tsx`, and `(` or `~` would be read as operators.
    return 'root-file:"' + path.replace("\\", "\\\\").replace('"', '\\"') + '"'


def _split_lines(text: str) -> list[str]:
    lines = text.split("\n")
    if text.endswith("\n"):
        lines = lines[:-1]
    return lines


def _windows(lines: list[str], hits: list[int], context: int) -> str:
    # `hits` are sorted 0-based line indexes. Like `grep -n -C`: match lines
    # get `N:`, context lines `N-`, and `--` separates groups that don't touch.
    hit_set = set(hits)
    width = len(str(len(lines)))
    out: list[str] = []
    shown_to = -1
    for hit in hits:
        low = max(hit - context, shown_to + 1, 0)
        high = min(hit + context, len(lines) - 1)
        if context > 0 and out and low > shown_to + 1:
            out.append("--")
        for index in range(low, high + 1):
            mark = ":" if index in hit_set else "-"
            out.append(str(index + 1).rjust(width) + mark + " " + lines[index])
        shown_to = max(shown_to, high)
    return "\n".join(out)


def numbered(text: str, start: int = 1, end: int | None = None) -> str:
    """Lines `start` to `end` of `text` (1-based, inclusive), each prefixed with its line number."""
    lines = _split_lines(text)
    last = len(lines) if end is None else min(end, len(lines))
    width = len(str(last))
    return "\n".join([str(n).rjust(width) + ": " + lines[n - 1] for n in range(max(start, 1), last + 1)])


def grep(text: str, pattern: str, context: int = 0, ignore_case: bool = False) -> str:
    """Numbered lines of `text` matching the Python regex `pattern`, with `context` lines around each match (`N:` match, `N-` context, `--` between groups)."""
    regex = re.compile(pattern, re.IGNORECASE if ignore_case else 0)
    lines = _split_lines(text)
    return _windows(lines, [i for i in range(len(lines)) if regex.search(lines[i])], context)


async def _read_one(revision: str, path: str) -> str | None:
    try:
        return await jj_file_show(revision=revision, paths=[_root_file(path)])
    except RuntimeError as error:
        if "No such path" in str(error):
            return None
        raise


async def read_files(revision: str, *paths: str) -> dict[str, str]:
    """Read files at `revision` in parallel: {path: contents}. Paths are exact repo-relative file paths. Paths that don't exist there are left out. A directory reads as ""."""
    contents = await asyncio.gather(*[_read_one(revision, path) for path in paths])
    files: dict[str, str] = {}
    for path, text in zip(paths, contents):
        if text is not None:
            files[path] = text
    return files


async def search(revision: str, pattern: str, *paths: str, context: int = 0, ignore_case: bool = False) -> str:
    """Search files at `revision` for the regex `pattern` with jj_file_search, only under `paths` (filesets) if given. With `context` 0, returns `path:line:text` lines. Otherwise returns each matching file under a `==> path <==` header, with `context` numbered lines around each match."""
    if context == 0:
        return await jj_file_search(revision=revision, pattern=pattern, ignore_case=ignore_case, paths=list(paths))
    # The file names, to split `path:line:text` lines exactly even when a path contains `:N:`.
    found, names = await asyncio.gather(
        jj_file_search(revision=revision, pattern=pattern, ignore_case=ignore_case, paths=list(paths)),
        jj_file_search(revision=revision, pattern=pattern, ignore_case=ignore_case, paths=list(paths), name_only=True),
    )
    longest_first = sorted(_split_lines(names), key=len, reverse=True)
    hits: dict[str, list[int]] = {}
    other: list[str] = []
    for line in _split_lines(found):
        matched = False
        for name in longest_first:
            if line.startswith(name + ":"):
                number = re.match(r"(\d+):", line[len(name) + 1 :])
                if number:
                    hits.setdefault(name, []).append(int(number.group(1)) - 1)
                    matched = True
                    break
        if not matched and line:
            other.append(line)
    files = await read_files(revision, *hits.keys())
    sections: list[str] = []
    for path, indexes in hits.items():
        if path in files:
            sections.append("==> " + path + " <==\n" + _windows(_split_lines(files[path]), indexes, context))
    return "\n\n".join(sections + other)
