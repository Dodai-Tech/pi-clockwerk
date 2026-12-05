#!/usr/bin/env nu
# ──────────────────────────────────────────────────────────────────────────────
# The factory binary packages the plugin depends on must be on npm
# ──────────────────────────────────────────────────────────────────────────────
# package.json lists @pi-clockwerk/<os>-<cpu> as optionalDependencies at one exact version (CORE_VERSION
# in extensions/core/binary.ts). Publishing the plugin before those exist would ship a plugin without
# its binary, so the release stops here until every one of them is on the registry.
#
# Usage:
#   nu scripts/ci/core_published.nu
# ──────────────────────────────────────────────────────────────────────────────

# `name@version` of every optional dependency, from a parsed package.json.
export def wanted [pkg: record]: nothing -> list<string> {
    $pkg | get -o optionalDependencies | default {} | transpose name version | each {|d| $"($d.name)@($d.version)" }
}

# The entries of `wanted` that `is_published` says are not on the registry.
export def missing [wanted: list<string>, is_published: closure]: nothing -> list<string> {
    $wanted | where {|w| not (do $is_published $w) }
}

def on_npm [spec: string]: nothing -> bool {
    let r = (do { ^npm view $spec version --prefer-online } | complete)
    $r.exit_code == 0 and ($r.stdout | str trim | is-not-empty)
}

def main [] {
    let want = wanted (open package.json)
    if ($want | is-empty) {
        print "no optional dependencies: nothing to check"
        return
    }
    let gone = missing $want {|w| on_npm $w }
    if ($gone | is-not-empty) {
        print --stderr $"(ansi red)not on npm yet:(ansi reset) ($gone | str join ', '). Publish the clockwerk-sw-factory release that builds them first."
        exit 1
    }
    print $"(ansi green)✓(ansi reset) all ($want | length) factory binary packages are on npm"
}
