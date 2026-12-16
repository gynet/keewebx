import { EntryIcon } from './icons';

export { Icon } from './icons';

export { Mark } from './brand-mark';

const TILE_COLORS = [
    ['blue', '#dce8f5', '#4776a6'],
    ['amber', '#f1e5cf', '#a77d35'],
    ['green', '#dfebe2', '#4b8564'],
    ['violet', '#e8e1f1', '#876aa8'],
    ['slate', '#deebed', '#518794'],
    ['coral', '#f1e0e3', '#af7180']
] as const;

/**
 * Custom images take priority; standard icons retain their vault semantics.
 * The pastel color stays the same for the same title.
 */
export function Tile({
    title,
    icon,
    customIcon,
    large
}: {
    title: string;
    icon?: string | null;
    customIcon?: string | null;
    large?: boolean;
}) {
    const size = large ? ' tile--large' : '';
    // Shared geometry also applies in extension pages with their own stylesheet.
    const geometry = {
        width: large ? '54px' : '36px',
        height: large ? '54px' : '36px',
        borderRadius: large ? '10px' : '8px',
        display: 'flex',
        flexShrink: 0,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundImage: 'none',
        boxShadow: 'none'
    };
    if (customIcon) {
        return (
            <span
                class={'tile tile--image' + size}
                aria-hidden="true"
                style={{ ...geometry, backgroundColor: 'var(--kx-sub, var(--sub, #f4f6f9))' }}
            >
                <img
                    src={customIcon}
                    alt=""
                    style={{
                        width: large ? '36px' : '24px',
                        height: large ? '36px' : '24px',
                        objectFit: 'contain'
                    }}
                />
            </span>
        );
    }
    let hash = 0;
    for (const ch of title.toLowerCase()) {
        hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
    }
    const [color, base, ink] = TILE_COLORS[hash % TILE_COLORS.length];
    return (
        <span
            class={'tile' + size}
            aria-hidden="true"
            style={{
                ...geometry,
                backgroundColor: `var(--kx-tile-${color}-base, ${base})`,
                color: `var(--kx-tile-${color}-ink, ${ink})`,
                filter: 'saturate(1.44)'
            }}
        >
            <EntryIcon name={icon} size={large ? 31 : 21} />
        </span>
    );
}
