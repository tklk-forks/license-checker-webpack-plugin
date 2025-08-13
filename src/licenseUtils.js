const { readFileSync, existsSync } = require("fs");
const { resolve, dirname, join } = require("path");
const glob = require("glob");
const { template } = require("lodash");
const satisfiesGlob = require("minimatch");
const { satisfies: isSatisfiedVersion } = require("semver");
const isValidLicense = require("spdx-expression-validate");
const isSatisfiedLicense = require("spdx-satisfies");
const wrap = require("wrap-ansi").default || require("wrap-ansi");
const LicenseError = require("./LicenseError");

const licenseGlob = "LICEN@(C|S)E*";
const licenseWrap = 80;

const getLicenseContents = dependencyPath => {
  const [licenseFilename] = glob.sync(licenseGlob, {
    cwd: dependencyPath,
    nocase: true,
    nodir: true
  });
  const licensePath = licenseFilename && resolve(dependencyPath, licenseFilename);
  return licensePath && wrap(readFileSync(licensePath).toString(), licenseWrap);
};

const getLicenseName = pkg => {
  // Valid license formats are an SPDX string expression
  // https://www.npmjs.com/package/spdx
  if (typeof pkg.license === "string") {
    return pkg.license;
  }
  // Check for deprecated licence formats
  // https://docs.npmjs.com/files/package.json#license
  if (typeof pkg.license === "object") {
    return pkg.license.type || "";
  }
  if (pkg.licenses && Array.isArray(pkg.licenses)) {
    const licenseName = pkg.licenses.map(license => license.type).join(" OR ");
    // Return the list of licenses as a composite license expression
    return pkg.licenses.length > 1 ? `(${licenseName})` : licenseName;
  }
  // Fall-back to an empty string and let the validation handle the error.
  return "";
};

const parsePackageName = pnpmPackageDir => {
  // Handle scoped packages like:
  // @github+relative-time-element@4.4.8 -> @github/relative-time-element
  // @citation-js+plugin-csl@0.7.18_@citation-js+core@0.7.18 -> @citation-js/plugin-csl
  // lodash@4.17.21 -> lodash

  // Remove peer dependency part (everything after _)
  let cleanPackageDir = pnpmPackageDir.split("_")[0];

  // Find the last @ which separates the version
  const lastAtIndex = cleanPackageDir.lastIndexOf("@");
  if (lastAtIndex === -1) {
    return cleanPackageDir; // No version specified
  }

  let nameWithScope = cleanPackageDir.substring(0, lastAtIndex);

  // Handle scoped packages: replace + with /
  if (nameWithScope.startsWith("@")) {
    nameWithScope = nameWithScope.replace(/\+/g, "/");
  }

  return nameWithScope;
};

const findPackageJson = dependencyPath => {
  const directPath = join(dependencyPath, "package.json");
  if (existsSync(directPath)) {
    return directPath;
  }

  // Handle pnpm .pnpm directory structure
  const match = dependencyPath.match(/[/\\]\.pnpm[/\\]([^/\\]+)/);
  if (match) {
    const pnpmPackageDir = match[1];
    const packageName = parsePackageName(pnpmPackageDir);

    // For pnpm structure: .pnpm/package@version/node_modules/package/
    const pnpmRoot = dependencyPath.substring(0, dependencyPath.indexOf(".pnpm"));
    const pnpmBasePath = join(pnpmRoot, ".pnpm", pnpmPackageDir, "node_modules", packageName);
    const pnpmPackageJsonPath = join(pnpmBasePath, "package.json");

    if (existsSync(pnpmPackageJsonPath)) {
      return pnpmPackageJsonPath;
    }

    const possiblePaths = [
      join(dependencyPath, "node_modules", packageName, "package.json"),
      join(dirname(dependencyPath), pnpmPackageDir, "node_modules", packageName, "package.json"),
      join(
        dirname(dirname(dependencyPath)),
        pnpmPackageDir,
        "node_modules",
        packageName,
        "package.json"
      )
    ];

    for (const pnpmPath of possiblePaths) {
      if (existsSync(pnpmPath)) {
        return pnpmPath;
      }
    }
  }

  // Traverse up directory tree as fallback
  let currentPath = dependencyPath;
  let attempts = 0;
  const maxAttempts = 5;

  while (attempts < maxAttempts) {
    const packageJsonPath = join(currentPath, "package.json");
    if (existsSync(packageJsonPath)) {
      return packageJsonPath;
    }

    const parentPath = dirname(currentPath);
    if (parentPath === currentPath) break;
    currentPath = parentPath;
    attempts++;
  }

  return directPath;
};

const getLicenseInformationForDependency = dependencyPath => {
  try {
    const packageJsonPath = findPackageJson(dependencyPath);
    const pkg = require(packageJsonPath);
    const actualDependencyPath = dirname(packageJsonPath);

    // Skip packages without proper names (likely internal or broken packages)
    if (!pkg.name || pkg.name.startsWith(".")) {
      return null;
    }

    return {
      name: pkg.name,
      version: pkg.version,
      author: (pkg.author && pkg.author.name) || pkg.author,
      repository: (pkg.repository && pkg.repository.url) || pkg.repository,
      licenseName: getLicenseName(pkg),
      licenseText: getLicenseContents(actualDependencyPath)
    };
  } catch (error) {
    // Skip packages that can't be read
    return null;
  }
};

const getLicenseInformationForCompilation = (compilation, filter) => {
  const fileDependencies = Array.from(compilation.fileDependencies);
  return fileDependencies.reduce((memo, dependencyPath) => {
    const match = dependencyPath.match(filter);
    if (match) {
      const [, rootPath, dependencyName] = match;
      const licenseInfo = getLicenseInformationForDependency(rootPath);
      if (licenseInfo) {
        memo[dependencyName] = licenseInfo;
      }
    }
    return memo;
  }, {});
};

const getLicenseViolations = (licenseInformation, allow) => {
  return Object.keys(licenseInformation).reduce((memo, name) => {
    const { version, licenseName } = licenseInformation[name];
    if (!licenseName || licenseName === "UNLICENSED") {
      memo.push(new LicenseError(`${name}@${version} is unlicensed`));
    } else if (!isValidLicense(licenseName) || !isSatisfiedLicense(licenseName, allow)) {
      memo.push(new LicenseError(`${name}@${version} has disallowed license ${licenseName}`));
    }
    return memo;
  }, []);
};

const getSortedLicenseInformation = licenseInformation => {
  const licenses = Object.values(licenseInformation);
  licenses.sort(({ name: nameA }, { name: nameB }) => (nameA < nameB ? -1 : nameA > nameB ? 1 : 0));
  return licenses;
};

const parseVersionExpression = expr => expr.split(/(?!^)@/);

const ignoreLicenses = (licenseInformation, ignore) => {
  return Object.keys(licenseInformation).reduce(
    (memo, dependencyName) =>
      ignore.reduce((memo, ignoredExpression) => {
        const { version: dependencyVersion } = licenseInformation[dependencyName];
        const [ignoredName, ignoredVersionRange] = parseVersionExpression(ignoredExpression);
        const matchesName = satisfiesGlob(dependencyName, ignoredName);
        const matchesVersion =
          !ignoredVersionRange || isSatisfiedVersion(dependencyVersion, ignoredVersionRange);
        if (matchesName && matchesVersion) {
          delete memo[dependencyName];
        }
        return memo;
      }, memo),
    JSON.parse(JSON.stringify(licenseInformation))
  );
};

const overrideLicenses = (licenseInformation, override) => {
  return Object.keys(licenseInformation).reduce(
    (memo, dependencyName) =>
      Object.keys(override).reduce((memo, overriddenKey) => {
        const { version: dependencyVersion } = licenseInformation[dependencyName];
        const [overriddenName, overriddenVersionRange] = parseVersionExpression(overriddenKey);
        const matchesName = dependencyName === overriddenName;
        const matchesVersion =
          !overriddenVersionRange || isSatisfiedVersion(dependencyVersion, overriddenVersionRange);
        if (matchesName && matchesVersion) {
          Object.assign(memo[dependencyName], override[overriddenKey]);
        }
        return memo;
      }, memo),
    JSON.parse(JSON.stringify(licenseInformation))
  );
};

const writeLicenseInformation = (outputWriter, dependencies) => {
  if (typeof outputWriter === "string") {
    outputWriter = template(readFileSync(outputWriter));
  }
  return outputWriter({ dependencies });
};

module.exports = {
  getLicenseName,
  getLicenseContents,
  getLicenseInformationForCompilation,
  getLicenseViolations,
  getSortedLicenseInformation,
  ignoreLicenses,
  overrideLicenses,
  writeLicenseInformation
};
