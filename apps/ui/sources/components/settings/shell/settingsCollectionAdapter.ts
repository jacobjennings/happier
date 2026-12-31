import { createEntityFilterConditionCodecV1, defineEntityFilterFieldV1, defineEntityFilterUnknownFieldsV1, type EntityFilterRegistryV1 } from '@happier-dev/protocol/collections/filter/fieldRegistryV1';
import { matchEntityFilterSetV1, StringSetSelectionV1Schema, type SetSelectionV1 } from '@happier-dev/protocol/collections/filter/entityListFilterV1';
import type { SettingsColumnFilterV1 } from '@happier-dev/protocol/actions/scopeActionFamily';

export type SettingsCollectionRowFacts<Field extends string> = Readonly<{
    key: string;
    fields: Readonly<Partial<Record<Field, readonly string[] | null>>>;
}>;

const setConditions = createEntityFilterConditionCodecV1<SetSelectionV1<string>>({
    encoding: 'set', parseValue: value => StringSetSelectionV1Schema.parse(value),
});

/** Adapts held collection facts to the shared list condition registry. */
export function defineSettingsCollectionAdapter<const Field extends string>(
    fields: readonly Field[],
): EntityFilterRegistryV1<SettingsColumnFilterV1, SettingsCollectionRowFacts<Field>> {
    return [
        ...fields.map(id => defineEntityFilterFieldV1<SettingsColumnFilterV1, SettingsCollectionRowFacts<Field>, SetSelectionV1<string>>({
            id, kind: 'set', evaluators: ['list'], conditions: setConditions,
            readSelection: filter => filter[id],
            replaceSelection: (filter, selection) => {
                if (selection !== undefined) return { ...filter, [id]: selection };
                const next = { ...filter };
                delete next[id];
                return next;
            },
            match: (selection, row) => matchEntityFilterSetV1(selection, value => {
                const values = row.fields[id];
                return values == null ? 'unavailable' : values.includes(value) ? 'match' : 'miss';
            }),
        })),
        defineEntityFilterUnknownFieldsV1<SettingsColumnFilterV1, SettingsCollectionRowFacts<Field>>(fields),
    ];
}
