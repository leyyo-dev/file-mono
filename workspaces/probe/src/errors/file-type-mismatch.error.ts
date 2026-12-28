import { ErrorDef, UnprocessableContentError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * The content of a file contradicts the media type its client declared (`declared`): its magic
 * bytes show another type (`detected`), or it has none although the declared type has them (a
 * "PNG" that is text), or nothing confirms a type a browser would run (HTML, SVG, XML,
 * JavaScript). The file is refused, never stored under the declared type.
 */
@ErrorDef(FQN, { message: 'The content of the file is {{detected}}, not {{declared}}' })
export class FileTypeMismatchError extends UnprocessableContentError {}
