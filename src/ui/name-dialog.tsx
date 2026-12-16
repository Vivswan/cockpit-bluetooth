// A one-field dialog for a name the user may also reset to what the device or system calls itself.

import { Button } from "@patternfly/react-core/dist/esm/components/Button/index.js";
import { Form, FormGroup } from "@patternfly/react-core/dist/esm/components/Form/index.js";
import { Modal, ModalBody, ModalFooter, ModalHeader } from "@patternfly/react-core/dist/esm/components/Modal/index.js";
import { TextInput } from "@patternfly/react-core/dist/esm/components/TextInput/index.js";
import cockpit from "cockpit";
import { FormHelper } from "cockpit-components-form-helper";
import type { DialogResult } from "dialogs";
import { useState } from "react";

const _ = cockpit.gettext;
const FIELD_ID = "name-dialog-field";
const TITLE_ID = "name-dialog-title";

export interface NameDialogProps {
    readonly title: string;
    readonly help: string;
    readonly current: string;
    readonly resetLabel: string;
}

/** What the user chose: a new name, the reset, or nothing. A whitespace-only name cannot be saved. */
export type NameChoice =
    | { readonly kind: "name"; readonly value: string }
    | { readonly kind: "reset" }
    | { readonly kind: "cancel" };

/** Edit a name; resolves with the user's choice. */
export function NameDialog({
    title,
    help,
    current,
    resetLabel,
    dialogResult,
}: NameDialogProps & { readonly dialogResult: DialogResult<NameChoice> }): JSX.Element {
    const [value, setValue] = useState(current);
    const trimmed = value.trim();
    const cancel = (): void => dialogResult.resolve({ kind: "cancel" });
    const save = (): void => dialogResult.resolve({ kind: "name", value: trimmed });

    return (
        <Modal
            isOpen
            variant="small"
            position="top"
            onClose={cancel}
            elementToFocus={`#${FIELD_ID}`}
            aria-labelledby={TITLE_ID}
            data-testid="name-dialog"
        >
            <ModalHeader title={title} labelId={TITLE_ID} />
            <ModalBody>
                <Form
                    onSubmit={(event) => {
                        event.preventDefault();
                        if (trimmed !== "") save();
                    }}
                >
                    <FormGroup label={_("Name")} fieldId={FIELD_ID}>
                        <TextInput
                            id={FIELD_ID}
                            value={value}
                            onChange={(_event, text) => setValue(text)}
                            aria-describedby={`${FIELD_ID}-helper`}
                        />
                        <FormHelper fieldId={FIELD_ID} helperText={help} />
                    </FormGroup>
                </Form>
            </ModalBody>
            <ModalFooter>
                <Button variant="primary" onClick={save} isDisabled={trimmed === ""} data-action="save">
                    {_("Save")}
                </Button>
                <Button variant="secondary" onClick={() => dialogResult.resolve({ kind: "reset" })} data-action="reset">
                    {resetLabel}
                </Button>
                <Button variant="link" onClick={cancel} data-action="cancel">
                    {_("Cancel")}
                </Button>
            </ModalFooter>
        </Modal>
    );
}
