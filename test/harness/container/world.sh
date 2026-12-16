#!/bin/sh
# The fake world: the harness scripts in name order against the mock on the system bus. entrypoint.sh runs it once
# the mock is up; the dev panel's reset runs it again after a dbusmock Reset. A failing script fails the run.
set -eu

for script in /harness/*.py
do
    python3 "$script"
done
