import type { AppModel } from 'models/app-model';
import { linkedFileStorage } from 'storage/linked-local-file';
import { DatabaseDetails } from '../../../database-details';
import { t } from '../../../i18n';
import { canLinkLocalFile, LocalFileLink } from './local-file-link';

export function LinkedLocalFileSettings({ model }: { model: AppModel }) {
    const canLink = canLinkLocalFile(model);
    const files = model.files.filter(file => file.active && !file.demo &&
        (file.storage === linkedFileStorage || (!file.storage && canLink)));
    return <>
        {!canLink && <p class="general-preferences__help">
            {t('Linking requires browser storage and permission to save to local files.')}
        </p>}
        {canLink && files.length === 0 && <p class="muted">{t('Open a vault from browser storage to link it to a local file.')}</p>}
        {files.map(file => <div key={file.id} class="local-file-extension__vault">
            <h3 class="group-title">{file.name}</h3>
            <LocalFileLink model={model} file={file} />
            <DatabaseDetails model={model} file={file} />
        </div>)}
    </>;
}
