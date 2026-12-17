// The kebab menu of a device row, and of a service row in the details drawer: a plain toggle that says whose actions
// it holds, the items in a portal. The toggle is never disabled, so a choice returns the focus to it; while an action
// runs, the items that would start another are disabled instead.

import { Dropdown, DropdownList } from "@patternfly/react-core/dist/esm/components/Dropdown/index.js";
import { MenuToggle } from "@patternfly/react-core/dist/esm/components/MenuToggle/index.js";
import EllipsisVIcon from "@patternfly/react-icons/dist/esm/icons/ellipsis-v-icon.js";
import { type JSX, type ReactNode, type RefObject, useState } from "react";

export interface RowMenuProps {
    /** The toggle's accessible name: whose actions the menu holds. */
    readonly label: string;

    /** The menu's items. */
    readonly children: ReactNode;

    /** Where the row keeps the menu's root for a focus hand-off: the menu renders in a portal, outside the row. */
    readonly menuRef?: RefObject<HTMLDivElement>;

    /** The service the menu belongs to, when a list holds one menu per service. */
    readonly uuid?: string;

    /** The toggle's size; a list of several menus takes the small one. */
    readonly size?: "sm";
}

/** The row's menu behind a kebab; `label` says whose actions it holds. */
export function RowMenu({ label, children, menuRef, uuid, size }: RowMenuProps): JSX.Element {
    const [open, setOpen] = useState(false);

    return (
        <Dropdown
            {...(menuRef !== undefined && { ref: menuRef })}
            isOpen={open}
            onOpenChange={setOpen}
            onSelect={() => setOpen(false)}
            shouldFocusToggleOnSelect
            popperProps={{ position: "end" }}
            toggle={(ref) => (
                <MenuToggle
                    ref={ref}
                    variant="plain"
                    icon={<EllipsisVIcon />}
                    aria-label={label}
                    isExpanded={open}
                    onClick={() => setOpen(!open)}
                    data-action="menu"
                    {...(uuid !== undefined && { "data-uuid": uuid })}
                    {...(size !== undefined && { size })}
                />
            )}
        >
            <DropdownList>{children}</DropdownList>
        </Dropdown>
    );
}
