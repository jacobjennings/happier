export function canManageSavedSecretResource(resource: { ownerAccountId: string }, accountId: string): boolean {
    return resource.ownerAccountId === accountId;
}

/** A direct, Team, or Group use grant does not confer Saved Secret management. */
export function qualifySavedSecretResourceManagement<T extends { ownerAccountId: string; revision: number }>(
    resource: T | null,
    input: Readonly<{ accountId: string; expectedRevision?: number }>,
) {
    if (!resource) return { ok: false, error: "resource_not_found" } as const;
    if (!canManageSavedSecretResource(resource, input.accountId)) return { ok: false, error: "forbidden" } as const;
    if (input.expectedRevision !== undefined && resource.revision !== input.expectedRevision) {
        return { ok: false, error: "resource_changed" } as const;
    }
    return { ok: true, value: resource } as const;
}
