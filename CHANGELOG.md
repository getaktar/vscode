# Changelog

## Unreleased

### Changed

- **Several files at once:** three files go up side by side instead of one after another. Links keep the order the files were given in, and files with the same name still get names of their own.
- **Large files are faster:** three parts of a file go up at the same time. When one fails for good, nothing new starts and the upload is given up only after the parts on their way are done.

## 0.1.3

### Added

- **A token of its own:** newer Aktar apps can give each plugin its own token, which can be revoked without touching the others. The plugin now takes those tokens (`akt_...`) and names its token by its id when it checks that the app is Aktar, so an app with several tokens proves itself with this one. Older apps ignore the id and work as before.

## 0.1.2

- Destinations from the Aktar app that aren't S3 buckets are labelled as what they are: Custom Uploader, WebDAV or SFTP, and with Aktar for Mac 0.28.0 / Windows and Linux 0.22.0 also FTP, FTPS, SCP, Nextcloud, GitHub, Immich, pCloud, Folder and Imgur.

## 0.1.1

- Connecting to the Aktar app names the setting to turn on the way the app does: Settings > Integrations > Allow local connections.

## 0.1.0

First release.

- Paste and drop files into any editor and choose "Upload to your bucket with Aktar": Markdown links, HTML tags or bare URLs, depending on the file.
- Upload files from the Explorer and the editor tab menu; the links are copied.
- Share the selection (or the whole file) as a UTF-8 text link.
- Recent uploads, to copy a link again.
- Use the Aktar app's destinations through its local API (keys stay in the app), add one with a transfer link from any Aktar app, or enter it by hand (keys in the system keychain).
- English and Turkish.
