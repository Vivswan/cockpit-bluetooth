// The seven prompts bluetoothd can ask during pairing, one Modal keyed by the request kind.
// PairingProvider shows one at a time through a PromptSession, which feeds live updates and takes the one answer.

import { Button } from "@patternfly/react-core/dist/esm/components/Button/index.js";
import {
    DescriptionList,
    DescriptionListDescription,
    DescriptionListGroup,
    DescriptionListTerm,
} from "@patternfly/react-core/dist/esm/components/DescriptionList/index.js";
import { Form, FormGroup } from "@patternfly/react-core/dist/esm/components/Form/index.js";
import { Modal, ModalBody, ModalFooter, ModalHeader } from "@patternfly/react-core/dist/esm/components/Modal/index.js";
import { TextInput } from "@patternfly/react-core/dist/esm/components/TextInput/index.js";
import { Stack } from "@patternfly/react-core/dist/esm/layouts/Stack/index.js";
import cockpit from "cockpit";
import { FormHelper } from "cockpit-components-form-helper";
import type { CSSProperties, FormEvent, JSX, ReactNode } from "react";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

import { normalizeUuid, uuidName } from "../../bluez/decode/uuids";
import type { ObjectPath } from "../../bluez/types";
import { usePairing } from "../pairing";
import { PASSKEY_DIGITS, type PairingRequest, PIN_PATTERN } from "../protocol";
import type { PromptSession } from "./host";
import type { DeviceIdentity } from "./identity";

const _ = cockpit.gettext;
const TITLE_ID = "pairing-dialog-title";
const BODY_ID = "pairing-dialog-body";
const INPUT_ID = "pairing-dialog-input";
const FORM_ID = "pairing-dialog-form";
const PASSKEY_PATTERN = /^[0-9]{1,6}$/;
const MONOSPACE = "pf-v6-u-font-family-monospace";
const CODE_STYLE: CSSProperties = {
    fontFamily: "var(--pf-t--global--font--family--mono)",
    fontSize: "2.5rem",
    fontVariantNumeric: "tabular-nums",
    letterSpacing: "0.1em",
    textAlign: "center",
};

type RequestOf<K extends PairingRequest["kind"]> = Extract<PairingRequest, { readonly kind: K }>;

interface SessionProps {
    readonly session: PromptSession;
}

interface PromptProps<K extends PairingRequest["kind"]> extends SessionProps {
    readonly request: RequestOf<K>;
    /** Our Pair behind the prompt has bonded the device: nothing is left to answer or cancel. */
    readonly finishing: boolean;
}

interface ShellProps {
    readonly kind: PairingRequest["kind"];
    readonly title: string;
    readonly focus: string;
    readonly onClose: () => void;
    readonly footer: ReactNode;
    readonly finishing: boolean;
    readonly children: ReactNode;
}

/** The service an AuthorizeService request names: the profile's name where the page knows the UUID, and the UUID. */
interface ServiceRow {
    readonly name: string | null;
    readonly uuid: string;
}

/** Six digits, zero-padded: 42817 becomes "042817". */
function passkeyDigits(passkey: number): string {
    return String(passkey).padStart(PASSKEY_DIGITS, "0");
}

function Code({ digits }: { readonly digits: string }): JSX.Element {
    const grouped = digits.length === PASSKEY_DIGITS ? `${digits.slice(0, 3)} ${digits.slice(3)}` : digits;

    return (
        <p style={CODE_STYLE} data-testid="pairing-code">
            <span aria-hidden="true">{grouped}</span>
            <span className="pf-v6-screen-reader">{digits.split("").join(" ")}</span>
        </p>
    );
}

/**
 * The addresses a read gave, and the service a request names: every address and UUID in the monospace face the
 * list uses, a name before its address. A row whose read failed is left out rather than shown empty.
 */
function Identity({
    identity,
    service,
}: {
    readonly identity: DeviceIdentity;
    readonly service?: ServiceRow;
}): JSX.Element | null {
    const hasAdapter = identity.adapterAlias !== "" || identity.adapterAddress !== "";
    if (identity.address === "" && !hasAdapter && service === undefined) {
        return null;
    }

    return (
        <DescriptionList isHorizontal isCompact>
            {identity.address !== "" && (
                <DescriptionListGroup>
                    <DescriptionListTerm>{_("Device address")}</DescriptionListTerm>
                    <DescriptionListDescription>
                        <bdi className={MONOSPACE}>{identity.address}</bdi>
                    </DescriptionListDescription>
                </DescriptionListGroup>
            )}
            {hasAdapter && (
                <DescriptionListGroup>
                    <DescriptionListTerm>{_("Adapter")}</DescriptionListTerm>
                    <DescriptionListDescription>
                        {identity.adapterAlias} <bdi className={MONOSPACE}>{identity.adapterAddress}</bdi>
                    </DescriptionListDescription>
                </DescriptionListGroup>
            )}
            {service !== undefined && (
                <DescriptionListGroup>
                    <DescriptionListTerm>{_("Service")}</DescriptionListTerm>
                    <DescriptionListDescription>
                        {service.name !== null && <div>{service.name}</div>}
                        <code data-testid="pairing-uuid">{service.uuid}</code>
                    </DescriptionListDescription>
                </DescriptionListGroup>
            )}
        </DescriptionList>
    );
}

function Opening({ session }: SessionProps): JSX.Element {
    const { request, identity } = session;
    let sentence = cockpit.format(_("Pairing with $0."), identity.alias);
    if (request.incoming) {
        sentence =
            identity.adapterAlias === ""
                ? cockpit.format(_("$0 wants to pair."), identity.alias)
                : cockpit.format(_("$0 wants to pair with $1."), identity.alias, identity.adapterAlias);
    }

    return <p>{sentence}</p>;
}

/** Once the device is bonded the prompt only waits for the Pair to finish; cancelling it now would undo the bond. */
function FinishingFooter(): JSX.Element {
    return (
        <>
            <Button variant="danger" data-action="cancel-pairing" isDisabled>
                {_("Cancel pairing")}
            </Button>
            <span data-testid="pairing-finishing">{_("Paired. Finishing...")}</span>
        </>
    );
}

/**
 * The modal every prompt shares, placed at the top of the frame as Cockpit's dialogs are. The body is one stack with
 * one gutter, so a sentence, the identity rows and a code sit at the same pitch. The open prompt owns Escape: a
 * capture-phase listener on the document stops the key before PatternFly's handlers, which would also close any page
 * dialog open underneath. While the pairing behind it finishes, Escape and the close button do nothing and the footer
 * says so.
 */
function Shell({ kind, title, focus, onClose: onCloseProp, footer, finishing, children }: ShellProps): JSX.Element {
    const onClose = finishing ? () => undefined : onCloseProp;
    const close = useRef(onClose);
    useLayoutEffect(() => {
        close.current = onClose;
    });

    useEffect(() => {
        function onKeyDown(event: KeyboardEvent): void {
            if (event.key !== "Escape") {
                return;
            }

            event.stopPropagation();
            event.preventDefault();
            close.current();
        }

        document.addEventListener("keydown", onKeyDown, true);
        return () => document.removeEventListener("keydown", onKeyDown, true);
    }, []);

    return (
        <Modal
            isOpen
            variant="small"
            position="top"
            onClose={onClose}
            onEscapePress={() => undefined}
            aria-labelledby={TITLE_ID}
            aria-describedby={BODY_ID}
            elementToFocus={`#${focus}`}
            data-testid="pairing-dialog"
            data-kind={kind}
            data-finishing={finishing ? "true" : undefined}
        >
            <ModalHeader>
                <h1 id={TITLE_ID} tabIndex={-1} className="pf-v6-c-modal-box__title">
                    <span className="pf-v6-c-modal-box__title-text">{title}</span>
                </h1>
            </ModalHeader>
            <ModalBody>
                <Stack hasGutter id={BODY_ID}>
                    {children}
                </Stack>
            </ModalBody>
            <ModalFooter>{finishing ? <FinishingFooter /> : footer}</ModalFooter>
        </Modal>
    );
}

/** The one affirmative answer a decision prompt offers, first as in every dialog of the page, then Reject. */
function DecisionFooter({ session, confirmLabel }: SessionProps & { readonly confirmLabel: string }): JSX.Element {
    return (
        <>
            <Button variant="primary" data-action="confirm" onClick={() => session.answer({ ok: true })}>
                {confirmLabel}
            </Button>
            <Button
                variant="secondary"
                data-action="reject"
                onClick={() => session.answer({ ok: false, reason: "rejected" })}
            >
                {_("Reject")}
            </Button>
        </>
    );
}

/** Behind a display there is nothing to answer: our own Pair is cancelled, an incoming display only closed. */
function DisplayFooter({ session }: SessionProps): JSX.Element {
    if (session.request.incoming) {
        return (
            <>
                <Button variant="primary" data-action="cancel" onClick={() => session.acknowledge()}>
                    {_("Close")}
                </Button>
                <span>{_("Cancel on the other device.")}</span>
            </>
        );
    }

    return (
        <Button variant="danger" data-action="cancel-pairing" onClick={() => session.acknowledge()}>
            {_("Cancel pairing")}
        </Button>
    );
}

function CodeEntry({ session, request, finishing }: PromptProps<"request-pin" | "request-passkey">): JSX.Element {
    const [value, setValue] = useState("");
    const isPin = request.kind === "request-pin";
    const valid = (isPin ? PIN_PATTERN : PASSKEY_PATTERN).test(value);
    const showError = value !== "" && !valid;

    function submit(event: FormEvent): void {
        event.preventDefault();
        if (valid) {
            session.answer(isPin ? { pin: value } : { passkey: Number(value) });
        }
    }

    const title = isPin ? _("Enter PIN") : _("Enter passkey");
    const lead = isPin
        ? cockpit.format(_("Enter the PIN for $0."), session.identity.alias)
        : cockpit.format(_("Enter the passkey shown on $0."), session.identity.alias);
    const rule = isPin ? _("1 to 16 letters or digits, no spaces.") : _("Up to 6 digits, nothing else.");
    const footer = (
        <>
            <Button variant="primary" type="submit" form={FORM_ID} data-action="submit" isDisabled={!valid}>
                {isPin ? _("Submit PIN") : _("Submit passkey")}
            </Button>
            <Button variant="link" data-action="cancel" onClick={() => session.dismiss()}>
                {_("Cancel")}
            </Button>
        </>
    );

    return (
        <Shell
            kind={request.kind}
            title={title}
            focus={INPUT_ID}
            onClose={() => session.dismiss()}
            footer={footer}
            finishing={finishing}
        >
            <p>{lead}</p>
            <Form id={FORM_ID} onSubmit={submit}>
                <FormGroup label={isPin ? _("PIN") : _("Passkey")} fieldId={INPUT_ID}>
                    <TextInput
                        id={INPUT_ID}
                        value={value}
                        onChange={(_event, next) => setValue(next)}
                        validated={showError ? "error" : "default"}
                        autoComplete="off"
                        inputMode={isPin ? "text" : "numeric"}
                        maxLength={isPin ? 16 : 6}
                        aria-describedby={`${INPUT_ID}-helper`}
                    />
                    <FormHelper
                        fieldId={INPUT_ID}
                        helperText={rule}
                        helperTextInvalid={rule}
                        variant={showError ? "error" : "default"}
                    />
                </FormGroup>
            </Form>
            <Identity identity={session.identity} />
        </Shell>
    );
}

function DisplayPin({ session, request, finishing }: PromptProps<"display-pin">): JSX.Element {
    return (
        <Shell
            kind={request.kind}
            title={cockpit.format(_("Type this PIN on $0"), session.identity.alias)}
            focus={TITLE_ID}
            onClose={() => session.acknowledge()}
            footer={<DisplayFooter session={session} />}
            finishing={finishing}
        >
            <Code digits={request.pin} />
            <p>{_("Press Enter on the keyboard.")}</p>
            <Identity identity={session.identity} />
        </Shell>
    );
}

function DisplayPasskey({ session, request, finishing }: PromptProps<"display-passkey">): JSX.Element {
    return (
        <Shell
            kind={request.kind}
            title={cockpit.format(_("Type this passkey on $0"), session.identity.alias)}
            focus={TITLE_ID}
            onClose={() => session.acknowledge()}
            footer={<DisplayFooter session={session} />}
            finishing={finishing}
        >
            <Code digits={passkeyDigits(request.passkey)} />
            <p aria-live="polite" data-testid="pairing-entered">
                {cockpit.format(_("$0 of $1 digits entered"), request.entered, PASSKEY_DIGITS)}
            </p>
            <Identity identity={session.identity} />
        </Shell>
    );
}

function Confirm({ session, request, finishing }: PromptProps<"confirm">): JSX.Element {
    const { identity } = session;

    return (
        <Shell
            kind={request.kind}
            title={_("Confirm passkey")}
            focus={TITLE_ID}
            onClose={() => session.dismiss()}
            footer={<DecisionFooter session={session} confirmLabel={_("Confirm match")} />}
            finishing={finishing}
        >
            <Opening session={session} />
            <Identity identity={identity} />
            <p>{cockpit.format(_("Do these six digits match the ones on $0?"), identity.alias)}</p>
            <Code digits={passkeyDigits(request.passkey)} />
            <p>{_("Reject if the numbers differ or you did not expect this request.")}</p>
        </Shell>
    );
}

function Authorize({ session, request, finishing }: PromptProps<"authorize">): JSX.Element {
    const { identity } = session;

    return (
        <Shell
            kind={request.kind}
            title={cockpit.format(_("Allow pairing with $0?"), identity.alias)}
            focus={TITLE_ID}
            onClose={() => session.dismiss()}
            footer={<DecisionFooter session={session} confirmLabel={_("Allow pairing")} />}
            finishing={finishing}
        >
            <p>{_("There is no code to compare, so allow only a request you expected.")}</p>
            <Identity identity={identity} />
        </Shell>
    );
}

function AuthorizeService({ session, request, finishing }: PromptProps<"authorize-service">): JSX.Element {
    const { identity } = session;
    const known = uuidName(normalizeUuid(request.uuid) ?? request.uuid);
    const service = known === null ? null : _(known);

    return (
        <Shell
            kind={request.kind}
            title={_("Allow this service?")}
            focus={TITLE_ID}
            onClose={() => session.dismiss()}
            footer={<DecisionFooter session={session} confirmLabel={_("Allow once")} />}
            finishing={finishing}
        >
            <p>
                {service === null
                    ? cockpit.format(_("$0 wants to use a service this page does not know."), identity.alias)
                    : cockpit.format(_("$0 wants to use $1."), identity.alias, service)}
            </p>
            <Identity identity={identity} service={{ name: service, uuid: request.uuid }} />
        </Shell>
    );
}

/**
 * The prompt for the session's request; re-renders in place when the session changes. A display behind our own
 * Pair switches to the finishing footer once the device is bonded: nothing is left to answer, and cancelling
 * now would erase the bond. A prompt with an answer to give keeps it; a cancel from it reaches no bonded device.
 */
export function PairingDialog({ session }: SessionProps): JSX.Element {
    useSyncExternalStore(session.subscribe, () => session.version);
    const request = session.request;
    const { finishing } = usePairing();
    // Agent1 names the device by its object path; the helper passes it on as a string.
    const bonded = !request.incoming && finishing.has(request.device as ObjectPath);

    switch (request.kind) {
        case "request-pin":
        case "request-passkey":
            return <CodeEntry session={session} request={request} finishing={false} />;
        case "display-pin":
            return <DisplayPin session={session} request={request} finishing={bonded} />;
        case "display-passkey":
            return <DisplayPasskey session={session} request={request} finishing={bonded} />;
        case "confirm":
            return <Confirm session={session} request={request} finishing={false} />;
        case "authorize":
            return <Authorize session={session} request={request} finishing={false} />;
        case "authorize-service":
            return <AuthorizeService session={session} request={request} finishing={false} />;
    }
}
