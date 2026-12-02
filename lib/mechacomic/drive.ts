import { google } from 'googleapis';
import stream from 'stream';
import fs from 'fs';
import path from 'path';
import { MechaConfigService } from './config-service';

function escapeDriveQuery(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export class GoogleDriveUploader {
  private drive: any;
  private static folderLocks = new Map<string, Promise<void>>();

  static async create(): Promise<GoogleDriveUploader> {
    const uploader = new GoogleDriveUploader();
    await uploader.initialize();
    return uploader;
  }

  private static async withFolderLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    while (GoogleDriveUploader.folderLocks.has(key)) {
      await GoogleDriveUploader.folderLocks.get(key);
    }

    let resolveLock!: () => void;
    const lockPromise = new Promise<void>((resolve) => {
      resolveLock = resolve;
    });
    GoogleDriveUploader.folderLocks.set(key, lockPromise);

    try {
      return await fn();
    } finally {
      GoogleDriveUploader.folderLocks.delete(key);
      resolveLock();
    }
  }

  private async initialize() {
    const credentials = await MechaConfigService.getConfig('google_credentials');
    const token = await MechaConfigService.getConfig('google_token');

    if (!credentials) {
      throw new Error('Credenciais do Google não encontradas no banco de dados.');
    }

    if (credentials.installed || credentials.web) {
      if (!token) {
        throw new Error('Token do Google não encontrado no banco de dados.');
      }

      const { client_secret, client_id, redirect_uris } = credentials.installed || credentials.web;
      const oAuth2Client = new google.auth.OAuth2(client_id, client_secret, redirect_uris[0]);
      oAuth2Client.setCredentials(token);

      // Persiste automaticamente tokens renovados no banco preservando o refresh_token
      oAuth2Client.on('tokens', (newTokens) => {
        const merged = { ...token, ...newTokens };
        MechaConfigService.setConfig('google_token', merged).catch((err) => {
          console.error('Erro ao salvar token renovado do Google Drive:', err);
        });
      });

      this.drive = google.drive({ version: 'v3', auth: oAuth2Client });
    } else {
      const auth = new google.auth.GoogleAuth({
        credentials,
        scopes: ['https://www.googleapis.com/auth/drive.file']
      });
      this.drive = google.drive({ version: 'v3', auth });
    }
  }

  private constructor() {}

  async getOrCreateFolder(folderName: string, parentId?: string): Promise<string> {
    if (!this.drive) throw new Error('Drive não inicializado.');

    const lockKey = `${parentId || 'root'}:${folderName}`;
    return await GoogleDriveUploader.withFolderLock(lockKey, async () => {
      const escapedName = escapeDriveQuery(folderName);
      let query = `mimeType='application/vnd.google-apps.folder' and name='${escapedName}' and trashed=false`;
      if (parentId) {
        query += ` and '${parentId}' in parents`;
      }

      const res = await this.drive.files.list({
        q: query,
        fields: 'files(id, name)'
      });

      if (res.data.files && res.data.files.length > 0) {
        return res.data.files[0].id!;
      }

      const fileMetadata: any = {
        name: folderName,
        mimeType: 'application/vnd.google-apps.folder'
      };
      if (parentId) {
        fileMetadata.parents = [parentId];
      }

      const folder = await this.drive.files.create({
        requestBody: fileMetadata,
        fields: 'id'
      });

      return folder.data.id!;
    });
  }

  async uploadChapterZip(zipBuffer: Buffer, fileName: string, folderId: string): Promise<string> {
    if (!this.drive) throw new Error('Drive não inicializado.');

    const bufferStream = new stream.PassThrough();
    bufferStream.end(zipBuffer);

    const res = await this.drive.files.create({
      requestBody: {
        name: fileName,
        parents: [folderId]
      },
      media: {
        mimeType: 'application/zip',
        body: bufferStream
      },
      fields: 'id, webViewLink'
    });

    await this.drive.permissions.create({
      fileId: res.data.id!,
      requestBody: {
        role: 'reader',
        type: 'anyone'
      }
    });

    return res.data.webViewLink!;
  }

  async uploadChapterImages(
    imagePaths: string[],
    site: string,
    series: string,
    chapter: string,
    parentId?: string
  ): Promise<string> {
    if (!this.drive) throw new Error('Drive não inicializado.');

    const siteId = await this.getOrCreateFolder(site, parentId);
    const seriesId = await this.getOrCreateFolder(series, siteId);
    const chapterId = await this.getOrCreateFolder(chapter, seriesId);

    // Torna a pasta do capítulo pública
    await this.drive.permissions.create({
      fileId: chapterId,
      requestBody: { role: 'reader', type: 'anyone' }
    });

    // Verifica arquivos já existentes para evitar duplicação em re-downloads
    const existingRes = await this.drive.files.list({
      q: `'${chapterId}' in parents and trashed=false`,
      fields: 'files(id, name)',
      pageSize: 1000
    });
    const existingByName = new Map<string, string>();
    for (const file of existingRes.data.files || []) {
      if (file.name && file.id) {
        existingByName.set(file.name, file.id);
      }
    }

    // Upload em lotes controlados para evitar rate limit do Google Drive
    const UPLOAD_CONCURRENCY = 4;
    for (let i = 0; i < imagePaths.length; i += UPLOAD_CONCURRENCY) {
      const batch = imagePaths.slice(i, i + UPLOAD_CONCURRENCY);
      await Promise.all(
        batch.map(async (imgPath) => {
          const fileName = path.basename(imgPath);
          const media = {
            mimeType: 'image/jpeg',
            body: fs.createReadStream(imgPath)
          };

          const existingId = existingByName.get(fileName);
          if (existingId) {
            return this.drive.files.update({
              fileId: existingId,
              media,
              fields: 'id'
            });
          }

          return this.drive.files.create({
            requestBody: { name: fileName, parents: [chapterId] },
            media,
            fields: 'id'
          });
        })
      );
    }

    const folderData = await this.drive.files.get({ fileId: chapterId, fields: 'webViewLink' });
    return folderData.data.webViewLink!;
  }

  async listFolders(parentId: string): Promise<any[]> {
    if (!this.drive) throw new Error('Drive não inicializado.');

    const res = await this.drive.files.list({
      q: `'${parentId}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`,
      fields: 'files(id, name, webViewLink)',
      pageSize: 1000
    });

    return res.data.files || [];
  }

  async findFolderByName(folderName: string, parentId?: string): Promise<string | null> {
    if (!this.drive) throw new Error('Drive não inicializado.');

    const escapedName = escapeDriveQuery(folderName);
    let query = `mimeType='application/vnd.google-apps.folder' and name='${escapedName}' and trashed=false`;
    if (parentId) {
      query += ` and '${parentId}' in parents`;
    }

    const res = await this.drive.files.list({
      q: query,
      fields: 'files(id)'
    });

    if (res.data.files && res.data.files.length > 0) {
      return res.data.files[0].id!;
    }

    return null;
  }
}
