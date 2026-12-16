// A yes-or-no dialog for useDialogs().run. Cancel takes focus, so Enter alone never confirms.

import { Button } from "@patternfly/react-core/dist/esm/components/Button/index.js";
import { Modal, ModalBody, ModalFooter, ModalHeader } from "@patternfly/react-core/dist/esm/components/Modal/index.js";
import cockpit from "cockpit";
import type { DialogResult } from "dialogs";
import type { ReactNode } from "react";

const _ = cockpit.gettext;
const CANCEL_ID = "confirm-dialog-cancel";
const TITLE_ID = "confirm-dialog-title";

export interface ConfirmDialogProps {
    readonly title: string;
    readonly body: ReactNode;
    readonly confirmLabel: string;
    readonly destructive: boolean;
}

/** Resolves true on confirm, false on Cancel or Escape. */
export function ConfirmDialog({
    title,
    body,
    confirmLabel,
    destructive,
    dialogResult,
}: ConfirmDialogProps & { readonly dialogResult: DialogResult<boolean> }): JSX.Element {
    const cancel = (): void => dialogResult.resolve(false);

    return (
        <Modal
            isOpen
            variant="small"
            position="top"
            onClose={cancel}
            elementToFocus={`#${CANCEL_ID}`}
            aria-labelledby={TITLE_ID}
            data-testid="confirm-dialog"
        >
            <ModalHeader title={title} labelId={TITLE_ID} {...(destructive && { titleIconVariant: "warning" })} />
            <ModalBody>{body}</ModalBody>
            <ModalFooter>
                <Button
                    variant={destructive ? "danger" : "primary"}
                    onClick={() => dialogResult.resolve(true)}
                    data-action="confirm"
                >
                    {confirmLabel}
                </Button>
                <Button id={CANCEL_ID} variant="link" onClick={cancel} data-action="cancel">
                    {_("Cancel")}
                </Button>
            </ModalFooter>
        </Modal>
    );
}
