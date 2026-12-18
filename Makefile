# The page's name in package.json is its directory under /usr/share/cockpit and the suffix of the RPM name.
PACKAGE_NAME := $(shell awk '/"name":/ {gsub(/[",]/, "", $$2); print $$2}' package.json)
RPM_NAME := cockpit-$(PACKAGE_NAME)
# Release tags are vX.Y.Z; a checkout with no tag, or a tarball with no git repository, builds as 0.0.0.
VERSION := $(shell T=$$(git describe --tags 2>/dev/null) || T=0.0.0; echo $$T | sed 's/^v//' | tr '-' '.')
TARFILE = $(RPM_NAME)-$(VERSION).tar.xz
PREFIX ?= /usr/local
APPSTREAMFILE = src/org.cockpit_project.$(subst -,_,$(PACKAGE_NAME)).metainfo.xml
SOURCES = $(shell find src/ -type f)
# membership stamps (the macro below): each is rewritten only when its list changes, so a removed member re-makes
# what depends on the stamp, which file mtimes alone never show
SOURCE_SET = .sources
JS_SOURCES = $(shell find src/ -name '*.[jt]s' -o -name '*.[jt]sx')
HTML_SOURCES = $(shell find src/ -name '*.html')
PO_FILES = $(wildcard po/*.po)
PO_SET = po/.catalogs
# the tracked files are known only inside a checkout: `dist` computes the list and hands it to a recursive make, so
# nothing here needs a git repository at parse time (VERSION's git describe falls back) and a tarball installs without one
TRACKED ?=
TRACKED_SET = dist/.tracked
# stamp written after a frozen install, so a lockfile change reinstalls
NODE_MODULES_TEST = node_modules/.installed
# build.js ran in non-watch mode
DIST_TEST = runtime-npm-modules.txt
# build.js ran with NODE_ENV=production; the tarball ships that build and nothing else
PRODUCTION_STAMP = dist/.production
# one example file in pkg/lib to check if it was already checked out
COCKPIT_REPO_STAMP = pkg/lib/cockpit-po-plugin.js
# tarball members beyond the tracked tree and the build; packaging/packaging.mk appends its rendered files
DIST_EXTRA =
# common arguments for tar, mostly to make the generated tarballs reproducible
TAR_ARGS = --sort=name --mtime "@$(shell git show --no-patch --format='%at')" --mode=go=rX,u+rw,a-s --numeric-owner --owner=0 --group=0

all: $(DIST_TEST)

# a failed recipe leaves no half-written target behind to pass as current next time
.DELETE_ON_ERROR:

.PHONY: force

# $(1) the stamp file, $(2) its list: forced every run, written only when the list changed
define membership_stamp
$(1): force
	@echo $(2) | cmp -s - $$@ || echo $(2) > $$@
endef
$(eval $(call membership_stamp,$(SOURCE_SET),$(SOURCES)))
$(eval $(call membership_stamp,$(PO_SET),$(PO_FILES)))
$(eval $(call membership_stamp,$(TRACKED_SET),$(TRACKED)))
$(PO_SET): | po
$(TRACKED_SET): $(PRODUCTION_STAMP)

# checkout common files from Cockpit repository required to build this project;
# this has no API stability guarantee, so check out a stable tag when you start
# a new project, use the latest release, and update it from time to time
COCKPIT_REPO_FILES = \
	pkg/lib \
	tools/build-debian-copyright \
	$(NULL)

COCKPIT_REPO_COMMIT = 755d9b71e39fdfafa50e6535efe349740dfc5974 # 374 + 8 commits
COCKPIT_REPO_TARBALL = https://codeload.github.com/cockpit-project/cockpit/tar.gz/$(strip $(COCKPIT_REPO_COMMIT))

$(COCKPIT_REPO_FILES): $(COCKPIT_REPO_STAMP)
# The tarball keeps the vendoring out of this repository's git: a `git fetch --depth=1` of the pin from here marks
# the whole repository shallow. tar -m stamps the checkout with the current time, so the stamp stays newer than
# this Makefile until the Makefile changes.
$(COCKPIT_REPO_STAMP): Makefile
	curl -fsSL $(COCKPIT_REPO_TARBALL) | tar xzm --strip-components=1 $(addprefix cockpit-$(strip $(COCKPIT_REPO_COMMIT))/,$(COCKPIT_REPO_FILES))

#
# i18n
#

LINGUAS=$(basename $(notdir $(PO_FILES)))

po:
	mkdir -p $@

# xgettext's C reader counts a trailing comma as one more argument, and a wrapped call ends in one: each
# :1,2t and :1,2,4t form takes such a call, which the exact counts beside it would skip
po/$(PACKAGE_NAME).js.pot: $(JS_SOURCES) Makefile | po
	xgettext --default-domain=$(PACKAGE_NAME) --output=$@ --language=C --keyword= \
		--add-comments=Translators: \
		--keyword=_:1,1t --keyword=_:1,2t --keyword=_:1c,2,2t --keyword=C_:1c,2 \
		--keyword=N_ --keyword=NC_:1c,2 \
		--keyword=gettext:1,1t --keyword=gettext:1,2t --keyword=gettext:1c,2,2t \
		--keyword=ngettext:1,2,3t --keyword=ngettext:1,2,4t --keyword=ngettext:1c,2,3,4t \
		--keyword=gettextCatalog.getString:1,3c --keyword=gettextCatalog.getPlural:2,3,4c \
		--from-code=UTF-8 $(JS_SOURCES) && \
	sed -i '/^#/ s/, c-format//; s/charset=CHARSET/charset=UTF-8/g' $@

po/$(PACKAGE_NAME).html.pot: $(COCKPIT_REPO_STAMP) $(HTML_SOURCES) | po
	pkg/lib/html2po -o $@ $(HTML_SOURCES)

po/$(PACKAGE_NAME).manifest.pot: $(COCKPIT_REPO_STAMP) src/manifest.json | po
	pkg/lib/manifest2po -o $@ src/manifest.json

po/$(PACKAGE_NAME).metainfo.pot: $(APPSTREAMFILE) | po
	xgettext --default-domain=$(PACKAGE_NAME) --output=$@ $< && \
	sed -i 's/charset=CHARSET/charset=UTF-8/g' $@

po/$(PACKAGE_NAME).pot: po/$(PACKAGE_NAME).html.pot po/$(PACKAGE_NAME).js.pot po/$(PACKAGE_NAME).manifest.pot po/$(PACKAGE_NAME).metainfo.pot
	xgettext --output=$@ $^

po/LINGUAS: $(PO_SET) $(PO_FILES) | po
	echo $(LINGUAS) | tr ' ' '\n' > $@

# every language carries every string the code marks: msgcmp names each msgid of the template a catalog lacks or
# leaves untranslated; `msgmerge --update po/<lang>.po po/$(PACKAGE_NAME).pot` adds a new string for translation
check-po: po/$(PACKAGE_NAME).pot
	status=0; for po in $(PO_FILES); do msgcmp $$po po/$(PACKAGE_NAME).pot || status=1; done; exit $$status

#
# Build/Install/dist
#

$(DIST_TEST) $(PRODUCTION_STAMP): $(NODE_MODULES_TEST) $(COCKPIT_REPO_STAMP) $(SOURCES) $(SOURCE_SET) $(PO_SET) $(PO_FILES) package.json build.js

$(DIST_TEST):
	NODE_ENV=$(NODE_ENV) ./build.js

# build.js empties dist/ first, so a development build removes this stamp and the next dist rebuilds for production
$(PRODUCTION_STAMP):
	NODE_ENV=production ./build.js
	touch $@

watch: $(NODE_MODULES_TEST) $(COCKPIT_REPO_STAMP)
	NODE_ENV=$(NODE_ENV) ./build.js --watch

clean:
	rm -rf dist/
	rm -f po/LINGUAS po/.catalogs .sources
	rm -f metafile.json runtime-npm-modules.txt

# the page as shipped: `make`, `make dist`, or the tarball put it there; install never builds it, and a prerequisite
# on the production stamp would pull the node_modules stamp (and bun) into a tarball install
dist/manifest.json:
	@test -f $@ || { echo "dist/ is missing: run make or make dist first" >&2; exit 1; }

# the page directory is build-owned, so an earlier install (index.js beside a later index.js.gz) is replaced, not merged
install: dist/manifest.json po/LINGUAS
	rm -rf "$(DESTDIR)$(PREFIX)/share/cockpit/$(PACKAGE_NAME)"
	mkdir -p "$(DESTDIR)$(PREFIX)/share/cockpit/$(PACKAGE_NAME)"
	cp -r dist/* "$(DESTDIR)$(PREFIX)/share/cockpit/$(PACKAGE_NAME)"
	mkdir -p "$(DESTDIR)$(PREFIX)/share/metainfo/"
	msgfmt --xml -d po \
		--template $(APPSTREAMFILE) \
		-o "$(DESTDIR)$(PREFIX)/share/metainfo/$(notdir $(APPSTREAMFILE))"

# this requires a built source tree and avoids having to install anything system-wide
devel-install: $(DIST_TEST)
	mkdir -p ~/.local/share/cockpit
	ln -sfn "$$(pwd)/dist" ~/.local/share/cockpit/$(PACKAGE_NAME)

# assumes that there was symlink set up using the above devel-install target,
# and removes it
devel-uninstall:
	rm -f ~/.local/share/cockpit/$(PACKAGE_NAME)

print-version:
	@echo "$(VERSION)"

dist:
	@$(MAKE) --no-print-directory TRACKED="$$(git ls-files | tr '\n' ' ')" $(TARFILE)
	@ls -1 $(TARFILE)

# we don't ship node_modules for license and compactness reasons; we ship a
# pre-built production dist/ (so it's not necessary) and bun.lock (so that
# node_modules/ can be reconstructed if necessary)
$(TARFILE): $(PRODUCTION_STAMP) $(TRACKED_SET) $(TRACKED)
	@test -n "$(TRACKED)" || { echo "run make dist: it lists the tracked files for the archive" >&2; exit 1; }
	if type appstream-util >/dev/null 2>&1; then appstream-util validate-relax --nonet $(APPSTREAMFILE); fi
	tar --xz $(TAR_ARGS) -cf $(TARFILE) --transform 's,^,$(RPM_NAME)/,' \
		--exclude node_modules \
		$(TRACKED) $(COCKPIT_REPO_FILES) $(DIST_TEST) metafile.json dist/ $(DIST_EXTRA)

$(NODE_MODULES_TEST): package.json bun.lock
	bun install --frozen-lockfile
	touch $@

.PHONY: all check-po clean install devel-install devel-uninstall print-version dist watch

-include packaging/packaging.mk
