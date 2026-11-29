import { isRecord } from '../records.ts';

/** Rendering depends on array order and values, while object key order belongs to serialization. */
export const visualJsonKey = (value: object): string =>
  JSON.stringify(value, (_key, child: unknown) =>
    isRecord(child) && !Array.isArray(child)
      ? Object.fromEntries(
          Object.keys(child)
            .sort((left, right) => Number(left > right) - Number(left < right))
            .map(key => [key, child[key]])
        )
      : child
  );
