import { AI_ILLUSTRATION_CREDIT, type ImageProvenance } from '@shared/lesson/imageProvenance';
import { imageAnnotateCopy as copy } from '@shared/lessonStudios/imageAnnotate.copy.it';
import {
  IMAGE_CREDIT_FONT_PX,
  IMAGE_CREDIT_LINE_PX,
  type ImageAnnotateSpec,
} from '@shared/lessonStudios/imageAnnotateSpec';
import { useId, useState } from 'react';
import { translateUiMessage as t } from '../../../../i18n/uiMessages.ts';
import './imageAnnotation.css';

type CreditedImage = ImageProvenance | ImageAnnotateSpec['image'];

export function ImageAnnotationCredit({
  image,
  annotated = true,
}: {
  image: CreditedImage;
  annotated?: boolean;
}) {
  return (
    <div
      className="image-annotation-credit"
      style={{
        fontSize: IMAGE_CREDIT_FONT_PX,
        lineHeight: `${IMAGE_CREDIT_LINE_PX}px`,
      }}
    >
      {image.kind === 'generated' ? (
        <span>{image.credit ?? AI_ILLUSTRATION_CREDIT}</span>
      ) : (
        <CommonsCredit image={image} annotated={annotated} />
      )}
    </div>
  );
}

function CommonsCredit({
  image,
  annotated,
}: {
  image: Exclude<CreditedImage, { kind: 'generated' }>;
  annotated: boolean;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const author = image.attribution || image.author;
  const license = image.license === 'Public domain' ? copy.publicDomain : image.license;
  return (
    <>
      <button
        aria-controls={panelId}
        aria-expanded={open}
        aria-label={copy.fullCredit}
        className="image-annotation-credit-button"
        type="button"
        onClick={() => setOpen(value => !value)}
        onKeyDown={event => {
          if (event.key === 'Escape') setOpen(false);
        }}
      >
        {author ? <span className="image-annotation-credit-author">{author}</span> : null}
        <span>
          {author ? ' · ' : ''}
          {license} · {copy.commons}
        </span>
      </button>
      <div id={panelId} className="image-annotation-credit-panel" data-open={open || undefined}>
        <a href={image.source} target="_blank" rel="noreferrer">
          {image.title} · {copy.commons}
        </a>
        {author ? <span>{author}</span> : null}
        {image.author && image.author !== author ? <span>{image.author}</span> : null}
        {image.credit && image.credit !== author ? <span>{image.credit}</span> : null}
        {image.licenseUrl ? (
          <a href={image.licenseUrl} target="_blank" rel="noreferrer">
            {license}
          </a>
        ) : (
          <span>{license}</span>
        )}
        {annotated ? <span>{copy.annotated}</span> : null}
      </div>
    </>
  );
}

export function UnavailableAnnotation() {
  return (
    <output className="image-annotation-unavailable">{t('Esempio visuale non disponibile')}</output>
  );
}
