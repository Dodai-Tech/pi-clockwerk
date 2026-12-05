#!/usr/bin/env nu
# Tests for scripts/ci/core_published.nu (pure helpers; no network)

use std/assert
use runner.nu *
use ../ci/core_published.nu [wanted, missing]

def "test core_published: name@version of every optional dependency" [] {
    let pkg = {optionalDependencies: {"@pi-clockwerk/linux-x64": "0.5.9", "@pi-clockwerk/win32-x64": "0.5.9"}}
    assert equal (wanted $pkg) ["@pi-clockwerk/linux-x64@0.5.9" "@pi-clockwerk/win32-x64@0.5.9"]
    assert equal (wanted {name: "x"}) []
}

def "test core_published: what the registry lacks is reported" [] {
    let w = ["a@1" "b@1" "c@1"]
    assert equal (missing $w {|s| $s != "b@1" }) ["b@1"]
    assert equal (missing $w {|s| true }) []
    assert equal (missing $w {|s| false }) $w
}

def main [] { run-tests }
