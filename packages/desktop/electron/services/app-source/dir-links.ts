// Windows launchers check that a commit has this file to know it carries the
// Update link fix (launcher/windows/stella-launcher.cpp, kFixedUpdateCheck):
// without it they treat every launch as a stuck update. Only its presence matters;
// the code is @stella/node-shared/app-source/dir-links.
export {};
