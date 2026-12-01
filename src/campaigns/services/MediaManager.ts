/*
 * This file is part of WPPConnect.
 *
 * WPPConnect is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Lesser General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * WPPConnect is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU Lesser General Public License for more details.
 *
 * You should have received a copy of the GNU Lesser General Public License
 * along with WPPConnect.  If not, see <https://www.gnu.org/licenses/>.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { MediaType } from '../types';

export interface AllowedMediaSpec {
  ext: string;
  mimeTypes: string[];
  mediaType: MediaType;
}

const ALLOWED_SPECS: AllowedMediaSpec[] = [
  { ext: '.jpg', mimeTypes: ['image/jpeg', 'image/jpg'], mediaType: 'image' },
  { ext: '.jpeg', mimeTypes: ['image/jpeg', 'image/jpg'], mediaType: 'image' },
  { ext: '.png', mimeTypes: ['image/png'], mediaType: 'image' },
  { ext: '.webp', mimeTypes: ['image/webp'], mediaType: 'image' },
  { ext: '.mp4', mimeTypes: ['video/mp4'], mediaType: 'video' },
  { ext: '.pdf', mimeTypes: ['application/pdf'], mediaType: 'document' },
];

export interface SavedMediaInfo {
  filePath: string;
  relativePath: string;
  filename: string;
  mimeType: string;
  mediaType: MediaType;
  sizeBytes: number;
}

export class MediaManager {
  private readonly uploadsDir: string;
  private readonly maxSizeBytes: number;

  constructor(
    uploadsDir: string = path.resolve(process.cwd(), 'uploads/campaigns'),
    maxSizeBytes: number = 16 * 1024 * 1024
  ) {
    this.uploadsDir = uploadsDir;
    this.maxSizeBytes = maxSizeBytes;
    if (!fs.existsSync(this.uploadsDir)) {
      fs.mkdirSync(this.uploadsDir, { recursive: true });
    }
  }

  public getUploadsDir(): string {
    return this.uploadsDir;
  }

  public detectMediaTypeByPath(filePath: string): MediaType | null {
    const ext = path.extname(filePath).toLowerCase();
    const spec = ALLOWED_SPECS.find((s) => s.ext === ext);
    return spec ? spec.mediaType : null;
  }

  public validateBuffer(
    buffer: Buffer,
    originalFilename: string,
    declaredMimeType?: string
  ): { ext: string; mimeType: string; mediaType: MediaType } {
    if (!buffer || buffer.length === 0) {
      throw new Error('Arquivo de mídia está vazio');
    }

    if (buffer.length > this.maxSizeBytes) {
      const limitMb = Math.round(this.maxSizeBytes / (1024 * 1024));
      throw new Error(
        `Arquivo excede o tamanho máximo permitido de ${limitMb} MB`
      );
    }

    const ext = path.extname(originalFilename).toLowerCase();
    const spec = ALLOWED_SPECS.find((s) => s.ext === ext);
    if (!spec) {
      throw new Error(
        `Extensão não permitida (${
          ext || 'sem extensão'
        }). Permitidos: JPG, JPEG, PNG, WEBP, MP4, PDF`
      );
    }

    if (declaredMimeType) {
      const normalizedMime = declaredMimeType
        .toLowerCase()
        .split(';')[0]
        .trim();
      if (!spec.mimeTypes.includes(normalizedMime)) {
        throw new Error(
          `MIME type "${normalizedMime}" incompatível com a extensão ${ext}`
        );
      }
    }

    if (!this.verifyMagicBytes(buffer, ext)) {
      throw new Error(
        `Integridade do arquivo inválida: conteúdo binário não corresponde a ${ext}`
      );
    }

    return {
      ext,
      mimeType: spec.mimeTypes[0],
      mediaType: spec.mediaType,
    };
  }

  public saveMedia(
    buffer: Buffer,
    originalFilename: string,
    declaredMimeType?: string
  ): SavedMediaInfo {
    const validated = this.validateBuffer(
      buffer,
      originalFilename,
      declaredMimeType
    );

    const safeBase =
      path
        .basename(originalFilename, validated.ext)
        .replace(/[^a-zA-Z0-9_-]/g, '_')
        .slice(0, 50) || 'media';
    const hash = crypto.randomBytes(6).toString('hex');
    const filename = `${Date.now()}_${hash}_${safeBase}${validated.ext}`;
    const filePath = path.join(this.uploadsDir, filename);

    fs.writeFileSync(filePath, buffer);

    return {
      filePath,
      relativePath: path.join('uploads', 'campaigns', filename),
      filename,
      mimeType: validated.mimeType,
      mediaType: validated.mediaType,
      sizeBytes: buffer.length,
    };
  }

  public verifyFileExistsAndValid(filePath: string): {
    valid: boolean;
    mediaType?: MediaType;
    error?: string;
  } {
    if (!fs.existsSync(filePath)) {
      return {
        valid: false,
        error: `Arquivo de mídia não encontrado: ${filePath}`,
      };
    }
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) {
      return { valid: false, error: 'Arquivo de mídia inválido ou vazio' };
    }
    const mediaType = this.detectMediaTypeByPath(filePath);
    if (!mediaType) {
      return { valid: false, error: 'Tipo de mídia não suportado' };
    }
    return { valid: true, mediaType };
  }

  private verifyMagicBytes(buffer: Buffer, ext: string): boolean {
    if (ext === '.jpg' || ext === '.jpeg') {
      return (
        buffer.length >= 3 &&
        buffer[0] === 0xff &&
        buffer[1] === 0xd8 &&
        buffer[2] === 0xff
      );
    }
    if (ext === '.png') {
      return (
        buffer.length >= 8 &&
        buffer[0] === 0x89 &&
        buffer[1] === 0x50 &&
        buffer[2] === 0x4e &&
        buffer[3] === 0x47
      );
    }
    if (ext === '.webp') {
      return (
        buffer.length >= 12 &&
        buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buffer.subarray(8, 12).toString('ascii') === 'WEBP'
      );
    }
    if (ext === '.pdf') {
      return (
        buffer.length >= 5 &&
        buffer.subarray(0, 5).toString('ascii') === '%PDF-'
      );
    }
    if (ext === '.mp4') {
      return (
        buffer.length >= 12 &&
        buffer.subarray(4, 8).toString('ascii') === 'ftyp'
      );
    }
    return false;
  }
}
