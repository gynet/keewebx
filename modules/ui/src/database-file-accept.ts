type PickerPlatform = Pick<Navigator, 'userAgent' | 'platform' | 'maxTouchPoints'>;

function acceptsCustomTypes({ userAgent, platform, maxTouchPoints }: PickerPlatform) {
    const ios = /iPhone|iPad|iPod/.test(userAgent)
        || (/Mac/.test(platform) && maxTouchPoints > 1);
    // iOS may not know the file type and disable files under an extension filter.
    // iPadOS can identify as a Mac; its multi-touch support distinguishes it.
    return !ios;
}

export function databaseFileAccept(platform: PickerPlatform) {
    return acceptsCustomTypes(platform) ? '.kdbx,.kdb' : undefined;
}

export function invitationFileAccept(platform: PickerPlatform) {
    return acceptsCustomTypes(platform) ? '.kwx-pair,image/*' : undefined;
}
