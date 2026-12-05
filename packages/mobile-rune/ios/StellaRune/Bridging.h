// What the Swift app sees from C and Objective-C (scripts/build-ios.sh: -import-objc-header).
#pragma once
#import <Foundation/Foundation.h>
#include "../../engine/include/stella_mobile_engine.h"
#include "MlDsa65.h"

NS_ASSUME_NONNULL_BEGIN

/// Runs `block` and hands back the Objective-C exception it raised as an NSError (nil when it
/// raised none). Swift can't catch NSExceptions, and AVFAudio raises them for conditions an app
/// can't check beforehand (a tap whose format the audio hardware changed under it), which would
/// otherwise abort the app. CatchException.m.
NSError *_Nullable StellaCatchException(NS_NOESCAPE void (^block)(void));

NS_ASSUME_NONNULL_END
