import type { MediaTypeMatcher } from './types.ts';

/** The characters of a type or a subtype name (`restricted-name` of RFC 6838), in lower case. */
const NAME = "[a-z0-9][a-z0-9!#$&^_.+'-]{0,126}";

/** A normalized media type: `type/subtype`. */
const MEDIA_TYPE = new RegExp(`^${NAME}/${NAME}$`);

/** A normalized pattern: a media type, `type/*` or `*\/*`. */
const PATTERN = new RegExp(`^(?:${NAME}/(?:${NAME}|\\*)|\\*/\\*)$`);

class MediaTypeMatcherImpl implements MediaTypeMatcher {
  normalize(mediaType: string): string {
    return (mediaType.split(';', 1)[0] ?? '').trim().toLowerCase();
  }

  isMediaType(text: string): boolean {
    return MEDIA_TYPE.test(this.normalize(text));
  }

  isPattern(text: string): boolean {
    return PATTERN.test(this.normalize(text));
  }

  matches(pattern: string, mediaType: string): boolean {
    const p = this.normalize(pattern);
    const type = this.normalize(mediaType);
    if (p === '*/*') {
      return true;
    }
    if (p.endsWith('/*')) {
      return type.startsWith(p.slice(0, -1));
    }
    return p === type;
  }

  isAllowed(mediaType: string, allow?: readonly string[], ban?: readonly string[]): boolean {
    if (ban?.some((p) => this.matches(p, mediaType)) === true) {
      return false;
    }
    return (
      allow === undefined || allow.length === 0 || allow.some((p) => this.matches(p, mediaType))
    );
  }
}

/** Matches media types against patterns with wildcards; `@MediaTypeIn` uses it. */
export const mediaTypeMatcher: MediaTypeMatcher = new MediaTypeMatcherImpl();
