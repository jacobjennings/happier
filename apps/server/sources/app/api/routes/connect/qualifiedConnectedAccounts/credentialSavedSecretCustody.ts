import { formatSharedSavedSecretRefV1, parseSavedSecretRefV1 } from "@happier-dev/protocol/account/settings/savedSecretReferenceV1";
import { parseQualifiedConnectedAccountCredentialPlaintextV1 } from "@happier-dev/protocol/connect/legacyConnectedServiceCompatibility";
import type { QualifiedCredentialSavedSecretCustodyV4 } from "@happier-dev/protocol/connect/qualifiedConnectedAccountsV4";

import {
    createSavedSecretResourceInTx,
    readSavedSecretRotationAudienceInTx,
    updateSavedSecretResourceInTx,
    validateSavedSecretResourceReferencesInTx,
    type CreateSavedSecretResourceInput,
} from "@/app/account/savedSecrets/savedSecretResourceService";
import type { TeamOperationAuthenticationContext } from "@/app/teams/actorContext";
import type { Tx } from "@/storage/inTx";
import type { QualifiedCredentialMutationParams } from "./credentialRepository";

export type CredentialSavedSecretCustody = Readonly<{
    authentication?: TeamOperationAuthenticationContext;
    selected?: QualifiedCredentialSavedSecretCustodyV4["selected"];
    creates?: readonly Omit<CreateSavedSecretResourceInput, "accountId">[];
    rotations?: QualifiedCredentialSavedSecretCustodyV4["rotations"];
}>;

export class CredentialSavedSecretRefusal extends Error {
    readonly status: "saved_secret_changed" | "saved_secret_unavailable";

    constructor(status: CredentialSavedSecretRefusal["status"]) {
        super(status);
        this.status = status;
    }
}

/** Admit exactly the referenced set, and rotate only resources already held by this credential. */
export function validateCredentialSavedSecretCustody(
    params: QualifiedCredentialMutationParams,
    heldIds: readonly string[],
): boolean {
    const ids = params.savedSecretResourceIds;
    const custody = params.savedSecretCustody;
    if (!ids && !custody && heldIds.length === 0) {
        // Ordinary inline credentials keep their existing write path.
        if (params.content.t !== "plain" || typeof params.content.v !== "object" || params.content.v === null
            || !("secretRefs" in params.content.v)) return true;
        const refs = params.content.v.secretRefs;
        return typeof refs === "object" && refs !== null && !Array.isArray(refs) && Object.keys(refs).length === 0;
    }
    if (!ids) return false;
    if (heldIds.length && (ids.length !== heldIds.length || heldIds.some(id => !ids.includes(id)))) return false;
    const selected = custody?.selected ?? [];
    const creates = custody?.creates ?? [];
    const rotations = custody?.rotations ?? [];
    if (selected.length + creates.length + rotations.length !== ids.length) return false;
    const capturedIds = new Set([...selected, ...creates, ...rotations].map(item => item.resourceId));
    if (capturedIds.size !== ids.length || ids.some(id => !capturedIds.has(id))) return false;
    if (creates.some(resource => resource.encryptionMode !== (params.content.t === "plain" ? "plain" : "e2ee")
        || resource.keyEnvelopes?.some(envelope => envelope.recipientAccountId !== params.accountId))
        || rotations.some(resource => !heldIds.includes(resource.resourceId))) return false;
    try {
        ids.forEach(formatSharedSavedSecretRefV1);
        if (params.content.t !== "plain") return true;
        const payload = parseQualifiedConnectedAccountCredentialPlaintextV1({
            ref: params.ref, authenticationModeId: params.authenticationModeId, plaintext: params.content.v,
        });
        const refs = new Set(Object.values(payload.secretRefs ?? {}).map(ref => {
            const parsed = parseSavedSecretRefV1(ref);
            return parsed.kind === "shared_resource" ? parsed.resourceId : null;
        }));
        return refs.size === ids.length && ids.every(id => refs.has(id));
    } catch {
        return false;
    }
}

/** Share the resource owner's audience with the credential writer's entry fence. */
export async function readCredentialRotationAudienceInTx(tx: Tx, params: QualifiedCredentialMutationParams): Promise<readonly string[]> {
    const rotations = params.savedSecretCustody?.rotations ?? [];
    const referenced = params.savedSecretResourceIds ?? [];
    if (!rotations.length || rotations.length > referenced.length) return [];
    const ids = [...new Set(rotations.map(rotation => rotation.resourceId))];
    return ids.every(id => referenced.includes(id)) ? await readSavedSecretRotationAudienceInTx(tx, params.accountId, ids) : [];
}

/** Any refusal aborts credential and resource writes and their queued publications. */
export async function settleCredentialSavedSecretCustodyInTx(tx: Tx, params: QualifiedCredentialMutationParams): Promise<void> {
    const custody = params.savedSecretCustody;
    if (!custody) return;
    const { accountId } = params;
    const selected = custody.selected ?? [];
    if (selected.length && !await validateSavedSecretResourceReferencesInTx(tx, {
        accountId, authentication: custody.authentication,
        references: selected.map(item => formatSharedSavedSecretRefV1(item.resourceId)),
        savedSecretRevisions: selected,
    })) throw new CredentialSavedSecretRefusal("saved_secret_changed");

    for (const resource of custody.creates ?? []) {
        const result = await createSavedSecretResourceInTx(tx, { ...resource, accountId, authentication: custody.authentication });
        if (!result.ok) throw new CredentialSavedSecretRefusal(result.error === "resource_changed" ? "saved_secret_changed" : "saved_secret_unavailable");
    }
    for (const resource of custody.rotations ?? []) {
        const result = await updateSavedSecretResourceInTx(tx, { ...resource, accountId });
        if (!result.ok) throw new CredentialSavedSecretRefusal(result.error === "resource_changed" ? "saved_secret_changed" : "saved_secret_unavailable");
    }
}
