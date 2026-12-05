import { driveImageUrls, type ViewDriveClient } from "@stella/views/picked-files";

let client: ViewDriveClient | null = null;

export const setViewDriveClient = (next: ViewDriveClient | null) => {
  client = next;
};

export const viewDriveUrls = driveImageUrls(() => client);
