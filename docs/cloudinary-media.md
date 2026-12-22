# CAC Cloudinary media

When the Cloudinary Compose override is enabled, Payload stores new image originals and generated sizes in Cloudinary. Existing media URLs, database IDs, and relationships stay the same. Video uploads continue to use the existing media volume. The Cloudinary URL credential is an operations-managed read-only file. Images and encrypted backup archives belong outside GitHub.

The override example is installed at `/etc/cac-deploy/cloudinary.yml` by the server operator. The installer supplies the authorized Cloudinary credential separately and confirms that the application UID can read the bind-mounted file. The server-side CAC app deployer verifies the mount and starts the candidate preview without the media volume. Before switching production, correct service health and Cloudinary image delivery must both pass in that preview.

Existing originals must be present in the managed Cloudinary namespace and in a restore-tested independent backup. Keep the local originals through the first production check. A release from before the Cloudinary change needs its media restored from a verified backup before being used as a rollback target. Release previews intentionally fail if a Cloudinary-configured candidate cannot serve images without the local volume.

The currently deployed CAC application was built from `0ec2645eac7d8c8e632309cb3a42a6999e0a79ec` and subsequently upgraded on the host to Node 22.23.4. The Dockerfile now pins that Node version so future builds retain the running production runtime version. Production deployments from GitHub require a manual workflow dispatch after these changes reach the default branch.
