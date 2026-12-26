//! Verify release artifacts without access to the publisher's private key.
use base64::{engine::general_purpose::STANDARD, Engine};
use minisign_verify::{PublicKey, Signature};
use std::{env, error::Error, fs};

fn main() -> Result<(), Box<dyn Error>> {
    let args: Vec<_> = env::args().skip(1).collect();
    let [path, version] = args.as_slice() else {
        return Err("usage: verify-update <installer> <version>".into());
    };
    let public = env::var("FARINK_UPDATE_PUBLIC_KEY")?;
    let key = PublicKey::decode(&String::from_utf8(STANDARD.decode(public.trim())?)?)?;
    let encoded = fs::read_to_string(format!("{path}.sig"))?;
    let signature = Signature::decode(&String::from_utf8(STANDARD.decode(encoded.trim())?)?)?;
    key.verify(&fs::read(path)?, &signature, false)?;
    let mut versions = signature
        .trusted_comment()
        .split('\t')
        .filter_map(|field| field.strip_prefix("version:"));
    if versions.next() != Some(version.as_str()) || versions.next().is_some() {
        return Err("the signed version does not match the release".into());
    }
    println!("Verified updater signature and version {version}");
    Ok(())
}
