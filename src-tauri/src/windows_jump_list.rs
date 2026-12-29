//! Windows taskbar actions. Explorer launches CONV2 with a whitelisted action.
use std::path::Path;
use windows::{
    core::{Interface, Result, HSTRING},
    Win32::{
        Storage::EnhancedStorage::PKEY_Title,
        System::Com::{
            CoCreateInstance, CoInitializeEx, CoUninitialize, StructuredStorage::PROPVARIANT,
            CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
        },
        UI::Shell::{
            Common::{IObjectArray, IObjectCollection},
            DestinationList, EnumerableObjectCollection, ICustomDestinationList, IShellLinkW,
            PropertiesSystem::{IPropertyStore, PSCoerceToCanonicalValue},
            ShellLink,
        },
    },
};

pub(super) fn install(id: String, executable: &Path, show_updates: bool) -> Result<()> {
    // This worker owns one STA for the complete destination-list transaction.
    unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()? };
    let result = write_tasks(&id, executable, show_updates);
    unsafe { CoUninitialize() };
    result
}

fn write_tasks(id: &str, executable: &Path, show_updates: bool) -> Result<()> {
    let exe = HSTRING::from(executable.as_os_str());
    unsafe {
        let destinations: ICustomDestinationList =
            CoCreateInstance(&DestinationList, None, CLSCTX_INPROC_SERVER)?;
        destinations.SetAppID(&HSTRING::from(id))?;
        let _: IObjectArray = destinations.BeginList(&mut 0)?;
        let result = (|| {
            let tasks: IObjectCollection =
                CoCreateInstance(&EnumerableObjectCollection, None, CLSCTX_INPROC_SERVER)?;
            for (action, title) in [
                ("open-files", "Open video files…"),
                ("open-settings", "Settings…"),
                ("check-updates", "Check for updates…"),
            ] {
                if action == "check-updates" && !show_updates {
                    continue;
                }
                let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
                link.SetPath(&exe)?;
                link.SetArguments(&HSTRING::from(format!("--conv2-jump={action}")))?;
                link.SetIconLocation(&exe, 0)?;
                let props: IPropertyStore = link.cast()?;
                let mut label = PROPVARIANT::from(title);
                PSCoerceToCanonicalValue(&PKEY_Title, &mut label)?;
                props.SetValue(&PKEY_Title, &label)?;
                props.Commit()?;
                tasks.AddObject(&link)?;
            }
            destinations.AddUserTasks(&tasks.cast::<IObjectArray>()?)?;
            destinations.CommitList()
        })();
        if result.is_err() {
            let _ = destinations.AbortList();
        }
        result
    }
}
