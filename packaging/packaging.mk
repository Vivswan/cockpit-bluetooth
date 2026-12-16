# Distro packaging on top of the Makefile's dist: the node tarball, the spec, the PKGBUILD, the Debian files, and
# the rpm and deb builds in containers. Included by the Makefile's last line, so PACKAGE_NAME, RPM_NAME, VERSION,
# TARFILE, TAR_ARGS, DIST_TEST and DIST_EXTRA are already set.

SPEC := packaging/rpm/$(RPM_NAME).spec
NODE_CACHE := $(RPM_NAME)-node-$(VERSION).tar.xz
PKGBUILD := packaging/arch/PKGBUILD
SRCINFO := packaging/arch/.SRCINFO
DEB_CHANGELOG := packaging/debian/changelog
DEB_COPYRIGHT := packaging/debian/copyright
# The template fields; envsubst reads them from the environment, so a value needs no shell quoting.
export DEB_VERSION ?= $(VERSION)-1
export DEB_DISTRIBUTION ?= unstable
# Who signs the changelogs; the release job sets the real one from the PACKAGER_IDENTITY repository variable.
export PACKAGER_IDENTITY ?= example-user <example-user@example.com>
# The commit time, the same instant TAR_ARGS stamps on the tarball members; deferred, so a build tree without git
# (a distro package build) never runs it.
COMMIT_TIME = $(shell git show --no-patch --format=%at)
PODMAN ?= podman
# Extra `podman run` flags for hosts that need them (a workspace without CAP_SYS_ADMIN: -v /proc:/proc).
PODMAN_RUN_ARGS ?=
RPM_IMAGE ?= registry.fedoraproject.org/fedora:42
DEB_IMAGE ?= public.ecr.aws/docker/library/debian:trixie

# The checkout path single-quoted for the shell, an apostrophe closed and reopened, so mount and hash see it exactly.
CHECKOUT_PATH := '$(subst ','\'',$(CURDIR))'

# Make's build containers carry this checkout's id and the make kind, as the harness helper labels them, so they sit
# apart from other checkouts' and other kinds' containers. The id mirrors CHECKOUT_ID in the harness's
# test/harness/container/engine.ts: sha256 over the checkout path, 8 hex digits.
# Deferred so goals that never expand CHECKOUT_ID gain no sha256sum dependency.
CHECKOUT_ID = $(or $(shell printf '%s' $(CHECKOUT_PATH) | sha256sum | cut -c1-8),$(error cockpit-bluetooth: sha256sum printed no checkout id))
CONTAINER_LABELS = --label cockpit-bluetooth-harness=$(CHECKOUT_ID) --label cockpit-bluetooth-run=$(CHECKOUT_ID)-make

CONTAINER_RUN = $(PODMAN) run --rm $(PODMAN_RUN_ARGS) $(CONTAINER_LABELS) --volume $(CHECKOUT_PATH):/src --workdir /src

.DELETE_ON_ERROR:
# The parent and the recursive production make both build dist/ and the node archive: the parent runs its recipes one at a time, so the submake never overlaps a sibling.
.NOTPARALLEL:

# The Debian files ride inside the release tarball beside the sources they describe; the spec describes the tarball
# and stays beside it.
$(TARFILE): $(DEB_CHANGELOG) $(DEB_COPYRIGHT)
DIST_EXTRA += $(DEB_CHANGELOG) $(DEB_COPYRIGHT)

# The runtime modules alone, installed fresh from the lockfile and tarred like the release tarball. One logical
# line, so one shell runs it and its trap removes the scratch install however the recipe ends; --ignore-scripts
# keeps the project's postinstall out of a tree that has no Makefile.
$(NODE_CACHE): package.json bun.lock bunfig.toml
	scratch=$$(mktemp -d) && trap 'rm -rf "$$scratch"' EXIT \
	    && cp package.json bun.lock bunfig.toml "$$scratch/" \
	    && bun install --cwd "$$scratch" --production --frozen-lockfile --ignore-scripts \
	    && tar --xz $(TAR_ARGS) -cf $@ -C "$$scratch" node_modules

node-cache: $(NODE_CACHE)

# VERSION comes from git, not from a file, so the spec and the changelog are remade on every run (FORCE). The spec
# describes the tarball, so it reads the tarball: the module list comes out of the archive `make dist` built, and no
# later build of dist/ changes what the spec says; a list missing from the archive fails the recipe instead of
# emptying the Provides.
$(SPEC): packaging/rpm/$(RPM_NAME).spec.in dist FORCE
	list=$$(mktemp) && trap 'rm -f "$$list"' EXIT \
	    && tar -xOf $(TARFILE) $(RPM_NAME)/$(DIST_TEST) > "$$list" \
	    && NPM_PROVIDES="$$(awk '{print "Provides: bundled(npm(" $$1 ")) = " $$2}' "$$list")" \
	    && CHANGELOG_DATE="$$(LC_ALL=C date -u -d @$(COMMIT_TIME) '+%a %b %d %Y')" \
	    && VERSION='$(VERSION)' NPM_PROVIDES="$$NPM_PROVIDES" CHANGELOG_DATE="$$CHANGELOG_DATE" \
	       envsubst '$$VERSION $$NPM_PROVIDES $$PACKAGER_IDENTITY $$CHANGELOG_DATE' < $< > $@

spec: $(SPEC)

# The archives come from the Makefile's public dist target and this file's node-cache, never from their rules.
$(PKGBUILD): packaging/arch/PKGBUILD.in dist $(NODE_CACHE)
	VERSION='$(VERSION)' SOURCE_SHA256="$$(sha256sum $(TARFILE) | cut -d' ' -f1)" NODE_CACHE_SHA256="$$(sha256sum $(NODE_CACHE) | cut -d' ' -f1)" \
	envsubst '$$VERSION $$SOURCE_SHA256 $$NODE_CACHE_SHA256 $$PACKAGER_IDENTITY' < $< > $@

pkgbuild: $(PKGBUILD)

$(DEB_CHANGELOG): packaging/debian/changelog.in FORCE
	DEB_DATE="$$(LC_ALL=C date -R -u -d @$(COMMIT_TIME))" envsubst '$$DEB_VERSION $$DEB_DISTRIBUTION $$PACKAGER_IDENTITY $$DEB_DATE' < $< > $@

# Cockpit's generator (vendored by the Makefile beside pkg/lib) writes the node/* stanzas from the node tarball into
# a scratch file first, so its failure fails the recipe; the project licence text then enters through the template's
# #LICENSE line from LICENSE.md, which stays the text's one owner.
$(DEB_COPYRIGHT): packaging/debian/copyright.template $(NODE_CACHE) LICENSE.md tools/build-debian-copyright
	stanzas=$$(mktemp) && trap 'rm -f "$$stanzas"' EXIT \
	    && tools/build-debian-copyright $< $(NODE_CACHE) > "$$stanzas" \
	    && awk 'FNR == NR { text = text (NR > 1 ? "\n" : "") ($$0 == "" ? " ." : " " $$0); next } /^#LICENSE$$/ { print text; next } 1' LICENSE.md "$$stanzas" > $@

debian: $(DEB_CHANGELOG) $(DEB_COPYRIGHT)

srpm: RPMBUILD_MODE = -bs
rpm: RPMBUILD_MODE = -ba
srpm rpm: dist $(NODE_CACHE) $(SPEC)
	$(CONTAINER_RUN) $(RPM_IMAGE) sh packaging/rpm/build.sh $(RPMBUILD_MODE) $(SPEC) /src /src

deb: dist $(NODE_CACHE)
	$(CONTAINER_RUN) $(DEB_IMAGE) sh packaging/debian/build.sh $(VERSION) $(TARFILE) $(NODE_CACHE) packaging/debian /src

# The id the label carries, for the unit test that holds it equal to the harness's own.
print-checkout-id:
	@echo "$(CHECKOUT_ID)"

packages: rpm deb pkgbuild

clean-packaging:
	rm -f $(SPEC) $(PKGBUILD) $(SRCINFO) $(DEB_CHANGELOG) $(DEB_COPYRIGHT)
	rm -f $(RPM_NAME)-*.tar.xz $(RPM_NAME)-*.rpm $(RPM_NAME)_*.deb $(RPM_NAME)_*.changes $(RPM_NAME)_*.buildinfo $(RPM_NAME)-*.pkg.tar.zst

# No harness run sweeps the make kind (a run must never remove a developer's live build), so this is the one removal:
# every container of this checkout, running or not, by the harness label that names this checkout alone; with none
# present it exits 0.
clean-containers:
	$(PODMAN) rm --force --ignore --filter label=cockpit-bluetooth-harness=$(CHECKOUT_ID)

clean: clean-packaging

FORCE:

.PHONY: node-cache spec pkgbuild debian srpm rpm deb print-checkout-id packages clean-packaging clean-containers FORCE
