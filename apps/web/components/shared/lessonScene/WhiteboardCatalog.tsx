import { whiteboardCatalog } from '@shared/lessonStudios/whiteboardCatalog';
import type { WhiteboardSpec } from '@shared/lessonStudios/whiteboardSpec';

type Entities = ReturnType<typeof whiteboardCatalog>['entities'];

function EntityList({ entities }: { entities: Entities }) {
  return (
    <ul>
      {entities.map(({ label, members }) => (
        <li key={label}>
          <span>{label}</span>
          {members.length > 0 && <EntityList entities={members} />}
        </li>
      ))}
    </ul>
  );
}

export function WhiteboardCatalog({ spec }: { spec: WhiteboardSpec }) {
  const { entities, relations } = whiteboardCatalog(spec);
  return (
    <div className="whiteboard-catalog">
      <EntityList entities={entities} />
      {relations.length > 0 && (
        <ul>
          {relations.map(relation => (
            <li key={relation}>{relation}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
