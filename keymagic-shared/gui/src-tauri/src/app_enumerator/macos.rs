use anyhow::Result;
use crate::commands::AppInfo;
use cocoa::base::{id, nil};
use cocoa::base::{NO, YES};
use cocoa::foundation::{NSAutoreleasePool, NSPoint, NSRect, NSSize, NSString};
use objc::{class, msg_send, sel, sel_impl};
use std::collections::HashSet;
use base64::{Engine as _, engine::general_purpose::STANDARD};

pub fn get_running_apps() -> Result<Vec<AppInfo>> {
    let mut apps = Vec::new();
    let mut seen_identifiers = HashSet::new();
    
    unsafe {
        // Create autorelease pool
        let pool = NSAutoreleasePool::new(nil);
        
        // Get NSWorkspace shared instance
        let workspace_class = class!(NSWorkspace);
        let workspace: id = msg_send![workspace_class, sharedWorkspace];
        
        // Get running applications
        let running_apps: id = msg_send![workspace, runningApplications];
        let count: usize = msg_send![running_apps, count];
        
        for i in 0..count {
            let app: id = msg_send![running_apps, objectAtIndex: i];
            
            // Check if app has regular activation policy (user apps)
            let activation_policy: i64 = msg_send![app, activationPolicy];
            if activation_policy != 0 { // NSApplicationActivationPolicyRegular = 0
                continue;
            }
            
            // Get bundle identifier
            let bundle_id_nsstring: id = msg_send![app, bundleIdentifier];
            if bundle_id_nsstring == nil {
                continue;
            }
            
            let bundle_id = nsstring_to_string(bundle_id_nsstring);
            
            // Skip if we've already seen this bundle ID
            if seen_identifiers.contains(&bundle_id) {
                continue;
            }
            
            // Get localized name
            let name_nsstring: id = msg_send![app, localizedName];
            let display_name = if name_nsstring != nil {
                nsstring_to_string(name_nsstring)
            } else {
                bundle_id.split('.').last().unwrap_or("Unknown").to_string()
            };
            
            // Get icon
            let icon_base64 = get_app_icon_base64(app);
            
            apps.push(AppInfo {
                display_name,
                identifier: bundle_id.clone(),
                icon_base64,
                is_running: true,
            });
            
            seen_identifiers.insert(bundle_id);
        }
        
        pool.drain();
    }
    
    // Sort apps alphabetically by display name
    apps.sort_by(|a, b| a.display_name.cmp(&b.display_name));
    
    Ok(apps)
}

unsafe fn nsstring_to_string(nsstring: id) -> String {
    let bytes: *const u8 = msg_send![nsstring, UTF8String];
    let len: usize = msg_send![nsstring, lengthOfBytesUsingEncoding: 4]; // NSUTF8StringEncoding = 4
    
    if bytes.is_null() {
        return String::new();
    }
    
    let slice = std::slice::from_raw_parts(bytes, len);
    std::str::from_utf8_unchecked(slice).to_string()
}

unsafe fn get_app_icon_base64(app: id) -> Option<String> {
    // Get the app icon
    let icon: id = msg_send![app, icon];
    image_to_png_base64(icon)
}

/// Look up installed apps by bundle identifier, whether or not they are
/// running. Unknown identifiers come back with no icon and the identifier
/// as their name.
pub fn lookup_apps(identifiers: &[String]) -> Vec<AppInfo> {
    let mut result = Vec::new();
    unsafe {
        let pool = NSAutoreleasePool::new(nil);
        let workspace: id = msg_send![class!(NSWorkspace), sharedWorkspace];
        let file_manager: id = msg_send![class!(NSFileManager), defaultManager];

        for identifier in identifiers {
            let ns_id = NSString::alloc(nil).init_str(identifier);
            let url: id = msg_send![workspace, URLForApplicationWithBundleIdentifier: ns_id];
            let _: () = msg_send![ns_id, release];

            if url == nil {
                result.push(AppInfo {
                    display_name: identifier.clone(),
                    identifier: identifier.clone(),
                    icon_base64: None,
                    is_running: false,
                });
                continue;
            }

            let path: id = msg_send![url, path];
            let name: id = msg_send![file_manager, displayNameAtPath: path];
            let mut display_name = if name != nil { nsstring_to_string(name) } else { identifier.clone() };
            if let Some(stripped) = display_name.strip_suffix(".app") {
                display_name = stripped.to_string();
            }
            let icon: id = msg_send![workspace, iconForFile: path];

            result.push(AppInfo {
                display_name,
                identifier: identifier.clone(),
                icon_base64: image_to_png_base64(icon),
                is_running: false,
            });
        }

        pool.drain();
    }
    result
}

/// Icons are shown at about 28 points, so draw them at 64 pixels (enough
/// for Retina) instead of encoding the image's largest representation,
/// which for app icons is often 1024 pixels and megabytes of PNG.
const ICON_PIXELS: i64 = 64;

unsafe fn image_to_png_base64(icon: id) -> Option<String> {
    if icon == nil {
        return None;
    }

    let device_rgb = NSString::alloc(nil).init_str("NSDeviceRGBColorSpace");
    let rep: id = msg_send![class!(NSBitmapImageRep), alloc];
    let rep: id = msg_send![rep,
        initWithBitmapDataPlanes: std::ptr::null_mut::<*mut u8>()
        pixelsWide: ICON_PIXELS
        pixelsHigh: ICON_PIXELS
        bitsPerSample: 8i64
        samplesPerPixel: 4i64
        hasAlpha: YES
        isPlanar: NO
        colorSpaceName: device_rgb
        bytesPerRow: 0i64
        bitsPerPixel: 0i64];
    let _: () = msg_send![device_rgb, release];
    if rep == nil {
        return None;
    }

    let context: id = msg_send![class!(NSGraphicsContext), graphicsContextWithBitmapImageRep: rep];
    if context == nil {
        let _: () = msg_send![rep, release];
        return None;
    }
    let _: () = msg_send![class!(NSGraphicsContext), saveGraphicsState];
    let _: () = msg_send![class!(NSGraphicsContext), setCurrentContext: context];
    let size = ICON_PIXELS as f64;
    let target = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(size, size));
    let whole = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(0.0, 0.0));
    // NSCompositingOperationSourceOver = 2
    let _: () = msg_send![icon, drawInRect: target fromRect: whole operation: 2usize fraction: 1.0f64];
    let _: () = msg_send![context, flushGraphics];
    let _: () = msg_send![class!(NSGraphicsContext), restoreGraphicsState];

    // NSBitmapImageFileTypePNG = 4
    let png_data: id = msg_send![rep, representationUsingType: 4usize properties: nil];
    let result = if png_data != nil {
        let length: usize = msg_send![png_data, length];
        let bytes: *const u8 = msg_send![png_data, bytes];
        if !bytes.is_null() && length > 0 {
            Some(STANDARD.encode(std::slice::from_raw_parts(bytes, length)))
        } else {
            None
        }
    } else {
        None
    };
    let _: () = msg_send![rep, release];
    result
}
